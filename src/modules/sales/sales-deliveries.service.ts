import {
    BadRequestException,
    ConflictException,
    HttpException,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common'
import {
    Prisma,
    ReservationStatus,
    SalesDeliveryStatus,
    SalesInvoiceStatus,
    SalesOrderKind,
    SalesOrderStatus,
    SalesReturnStatus,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { SALES_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { deliveryTaskTargets } from './sales-work-items'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesIssuePostingService } from 'src/modules/inventory/sales-issue-posting.service'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import { SalesOrderStatusService } from './sales-order-status.service'
import { SalesReservationService } from './sales-reservation.service'
import { SalesReconciliationService } from './sales-reconciliation.service'
import { SalesLotService } from './sales-lot.service'
import { SalesWithdrawalsService } from './sales-withdrawals.service'
import { SalesWarehouseScopeService, ScopedActor } from './sales-warehouse-scope.service'
import { SalesInvoicesService } from './sales-invoices.service'
import { syncAdjustmentWarehouseState } from './sales-adjustment-progress'
import {
    ConfirmSalesDeliveryDto,
    ListSalesDeliveriesQueryDto,
    QuickConfirmSalesDeliveriesDto,
    ReturnSalesDeliveryDto,
    VoidSalesDeliveryDto,
} from './dto/sales-delivery.dto'

const deliveryDetailInclude = Prisma.validator<Prisma.SalesDeliveryInclude>()({
    warehouse: { select: { id: true, code: true, name: true } },
    salesOrder: {
        select: {
            id: true,
            orderNo: true,
            kind: true,
            status: true,
            orderDate: true,
            createdById: true,
            customer: { select: { id: true, code: true, name: true } },
        },
    },
    lines: {
        orderBy: { lineNo: 'asc' },
        include: {
            orderLine: {
                select: {
                    id: true,
                    lineNo: true,
                     productId: true,
                     supplySource: true,
                    orderedActualQty: true,
                    note: true,
                    product: { select: { id: true, code: true, name: true, uom: true } },
                },
            },
        },
    },
})

/**
 * A SalesDelivery is one warehouse's share of the work for an order (spec v1.2 D1).
 * GĐ 2 covers creating the jobs, the warehouse queue and the return-to-sales path;
 * confirming the issue (posting stock and cost) lands in GĐ 3.
 */
@Injectable()
export class SalesDeliveriesService {
    private readonly logger = new Logger(SalesDeliveriesService.name)

    constructor(
        private readonly prisma: PrismaService,
        private readonly events: SalesWorkflowEventsService,
        private readonly status: SalesOrderStatusService,
        private readonly scope: SalesWarehouseScopeService,
        private readonly issuePosting: SalesIssuePostingService,
        private readonly reservations: SalesReservationService,
        private readonly reconciliation: SalesReconciliationService,
        private readonly lots: SalesLotService,
        private readonly withdrawals: SalesWithdrawalsService,
        private readonly notificationOutbox: NotificationOutboxService,
        private readonly invoices: SalesInvoicesService,
    ) {}

    private async nextDeliveryNo(tx: Prisma.TransactionClient, date: Date) {
        const year = String(date.getUTCFullYear()).slice(-2)
        const month = String(date.getUTCMonth() + 1).padStart(2, '0')
        const period = `${year}${month}`
        const sequence = await tx.documentSequence.upsert({
            where: { moduleCode_period: { moduleCode: 'SALES_DELIVERY', period } },
            create: { moduleCode: 'SALES_DELIVERY', period, currentNo: 1 },
            update: { currentNo: { increment: 1 } },
        })
        return `XK${period}${String(sequence.currentNo).padStart(4, '0')}`
    }

    /**
     * Turns a fully held order into one job per issue warehouse. Idempotent: an order
     * that already has live deliveries is left alone.
     */
    async createForOrder(tx: Prisma.TransactionClient, orderId: string, actor: ScopedActor) {
        const existing = await tx.salesDelivery.count({
            where: { salesOrderId: orderId, status: { not: SalesDeliveryStatus.VOIDED } },
        })
        if (existing) return []

        const order = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: {
                customer: { select: { name: true } },
                lines: {
                    orderBy: { lineNo: 'asc' },
                    include: {
                        product: { select: { name: true } },
                        issueWarehouse: {
                            select: {
                                id: true,
                                code: true,
                                name: true,
                                legalEntity: { select: { partyId: true } },
                            },
                        },
                    },
                },
                reservations: {
                    where: { status: { in: [ReservationStatus.DRAFT, ReservationStatus.ACTIVE] } },
                    include: { lines: true },
                },
            },
        })

        const heldByLine = new Map<string, { actual: Prisma.Decimal; v15: Prisma.Decimal | null }>()
        for (const reservation of order.reservations) {
            for (const line of reservation.lines) {
                if (!line.salesOrderLineId) continue
                const current = heldByLine.get(line.salesOrderLineId)
                heldByLine.set(line.salesOrderLineId, {
                    actual: (current?.actual ?? new Prisma.Decimal(0)).plus(line.activeActualQty),
                    v15:
                        line.activeV15Qty == null && current?.v15 == null
                            ? null
                            : (current?.v15 ?? new Prisma.Decimal(0)).plus(line.activeV15Qty ?? 0),
                })
            }
        }

        // Group by issue warehouse + truck: each gets its own job and eventually its own
        // inventory posting. An order merged from the customer's "Đơn 1, 2, 3…" carries
        // several trucks at the same warehouse — one job per truck, never one plate for all.
        const byWarehouseAndTruck = new Map<string, typeof order.lines>()
        for (const line of order.lines) {
            if (!line.issueWarehouse) continue
            if (!heldByLine.get(line.id)?.actual.greaterThan(0)) continue
            const truck = (line.vehiclePlate ?? '').replace(/[^0-9A-Z]/gi, '').toUpperCase()
            const key = `${line.issueWarehouse.id}|${truck}|${(line.driverName ?? '').trim().toLowerCase()}`
            const group = byWarehouseAndTruck.get(key) ?? []
            group.push(line)
            byWarehouseAndTruck.set(key, group)
        }
        if (!byWarehouseAndTruck.size) return []

        const created: Array<{ id: string; deliveryNo: string; warehouseId: string; warehouseName: string }> = []
        for (const lines of byWarehouseAndTruck.values()) {
            const warehouse = lines[0].issueWarehouse!
            const warehouseId = warehouse.id
            const deliveryNo = await this.nextDeliveryNo(tx, order.orderDate)
            const delivery = await tx.salesDelivery.create({
                data: {
                    deliveryNo,
                    salesOrderId: orderId,
                    warehouseId,
                    status: SalesDeliveryStatus.READY,
                    plannedAt: order.orderDate,
                    // Truck/driver captured by sales on the line become this job's authoritative data.
                    vehiclePlate: lines[0].vehiclePlate,
                    driverName: lines[0].driverName,
                    createdById: actor.userId,
                    lines: {
                        create: lines.map((line, index) => ({
                            lineNo: index + 1,
                            salesOrderLineId: line.id,
                            ownerPartyId: warehouse.legalEntity.partyId,
                            plannedActualQty: heldByLine.get(line.id)!.actual,
                            plannedV15Qty: heldByLine.get(line.id)!.v15,
                        })),
                    },
                },
                select: { id: true, deliveryNo: true },
            })
            created.push({
                id: delivery.id,
                deliveryNo: delivery.deliveryNo,
                warehouseId,
                warehouseName: warehouse.name,
            })

            await this.events.record(tx, {
                entityType: 'SALES_DELIVERY',
                entityId: delivery.id,
                eventType: 'CREATE',
                toStatus: SalesDeliveryStatus.READY,
                actorId: actor.userId,
                version: 1,
                metadata: { salesOrderId: orderId, warehouseId },
            })
            await this.emitReady(tx, {
                deliveryId: delivery.id,
                deliveryNo: delivery.deliveryNo,
                version: 1,
                warehouseId,
                warehouseName: warehouse.name,
                orderNo: order.orderNo,
                customerName: order.customer.name,
                vehiclePlate: lines[0].vehiclePlate ?? '',
                excludeUserIds: [],
            })
        }
        return created
    }

    /**
     * Đơn đổi số lượng trước khi xuất (phiếu điều chỉnh đã duyệt): lệnh xuất đang chờ kho phải
     * mang lượng mới, không thì kho vẫn cân theo số cũ. Lượng kế hoạch = lượng đang giữ của
     * dòng đơn, cùng cách createForOrder dựng lệnh. Lệnh đổi thì đẩy version (kho đang mở
     * màn xác nhận theo bản cũ sẽ bị báo xung đột) và báo lại cho kho.
     *
     * `createIfMissing`: đơn lấy 1 lần trước đó thiếu hàng nên chưa có lệnh, nay đủ hàng thì
     * tạo lệnh như lúc duyệt.
     */
    async syncOpenDeliveriesWithOrder(
        tx: Prisma.TransactionClient,
        orderId: string,
        actor: ScopedActor,
        options: { createIfMissing: boolean },
    ) {
        const openDeliveries = await tx.salesDelivery.findMany({
            where: {
                salesOrderId: orderId,
                withdrawalRequestId: null,
                status: { in: [SalesDeliveryStatus.DRAFT, SalesDeliveryStatus.READY, SalesDeliveryStatus.RETURNED] },
            },
            include: {
                lines: true,
                warehouse: { select: { name: true } },
                salesOrder: { select: { orderNo: true, customer: { select: { name: true } } } },
            },
        })
        if (!openDeliveries.length) {
            if (!options.createIfMissing) return { revised: 0, created: 0 }
            const created = await this.createForOrder(tx, orderId, actor)
            return { revised: 0, created: created.length }
        }

        const held = await tx.inventoryReservationLine.findMany({
            where: {
                activeActualQty: { gt: 0 },
                reservation: {
                    salesOrderId: orderId,
                    withdrawalRequestId: null,
                    status: {
                        in: [ReservationStatus.DRAFT, ReservationStatus.ACTIVE, ReservationStatus.PARTIALLY_RELEASED],
                    },
                },
            },
            select: { salesOrderLineId: true, activeActualQty: true, activeV15Qty: true },
        })
        const heldByLine = new Map<string, { actual: Prisma.Decimal; v15: Prisma.Decimal | null }>()
        for (const line of held) {
            if (!line.salesOrderLineId) continue
            const current = heldByLine.get(line.salesOrderLineId)
            heldByLine.set(line.salesOrderLineId, {
                actual: (current?.actual ?? new Prisma.Decimal(0)).plus(line.activeActualQty),
                v15:
                    line.activeV15Qty == null && current?.v15 == null
                        ? null
                        : (current?.v15 ?? new Prisma.Decimal(0)).plus(line.activeV15Qty ?? 0),
            })
        }

        let revised = 0
        for (const delivery of openDeliveries) {
            const changes = delivery.lines
                .map((line) => ({ line, next: heldByLine.get(line.salesOrderLineId) }))
                .filter(({ line, next }) => next && !new Prisma.Decimal(line.plannedActualQty).equals(next.actual))
            if (!changes.length) continue

            // Chiếm lệnh trước khi sửa: kho vừa xác nhận xuất (đổi trạng thái/version) thì dừng,
            // không sửa lượng trên một lệnh đã ghi nhận.
            const claimed = await tx.salesDelivery.updateMany({
                where: { id: delivery.id, status: delivery.status, version: delivery.version },
                data: { version: { increment: 1 } },
            })
            if (!claimed.count) {
                throw new ConflictException({
                    code: 'SALES_DELIVERY_CHANGED_DURING_ADJUSTMENT',
                    message: `Lệnh xuất ${delivery.deliveryNo} vừa được kho xử lý — tải lại đơn rồi duyệt lại điều chỉnh.`,
                })
            }
            for (const { line, next } of changes) {
                await tx.salesDeliveryLine.update({
                    where: { id: line.id },
                    data: { plannedActualQty: next!.actual, plannedV15Qty: next!.v15 },
                })
            }
            const nextVersion = delivery.version + 1
            await this.events.record(tx, {
                entityType: 'SALES_DELIVERY',
                entityId: delivery.id,
                eventType: 'REVISE_QTY',
                fromStatus: delivery.status,
                toStatus: delivery.status,
                actorId: actor.userId,
                version: nextVersion,
                reason: 'Cập nhật lượng theo phiếu điều chỉnh đơn bán đã duyệt',
                metadata: {
                    lines: changes.map(({ line, next }) => ({
                        salesDeliveryLineId: line.id,
                        from: line.plannedActualQty.toString(),
                        to: next!.actual.toString(),
                    })),
                },
            })
            if (delivery.status === SalesDeliveryStatus.READY) {
                await this.emitReady(tx, {
                    deliveryId: delivery.id,
                    deliveryNo: delivery.deliveryNo,
                    version: nextVersion,
                    warehouseId: delivery.warehouseId,
                    warehouseName: delivery.warehouse.name,
                    orderNo: delivery.salesOrder.orderNo,
                    customerName: delivery.salesOrder.customer.name,
                    vehiclePlate: delivery.vehiclePlate ?? '',
                    excludeUserIds: actor.userId ? [actor.userId] : [],
                })
            }
            revised += 1
        }
        return { revised, created: 0 }
    }

    /**
     * Đơn đổi kho nhận bằng phiếu chuyển kho: hàng đã tới kho mới và được giữ lại ở đó, nên
     * lệnh xuất đang chờ phải đi theo hàng. Lệnh chỉ gồm các dòng được chuyển thì đổi kho;
     * lệnh còn dòng ở lại kho cũ thì tách các dòng được chuyển sang một lệnh mới ở kho đến
     * (mỗi kho một lệnh, một xe, một bút toán kho).
     */
    async moveOpenDeliveriesToWarehouse(
        tx: Prisma.TransactionClient,
        args: {
            salesOrderId: string
            fromWarehouseId: string
            toWarehouseId: string
            salesOrderLineIds: string[]
            reason: string
            actorId?: string | null
        },
    ) {
        const movedLineIds = new Set(args.salesOrderLineIds)
        const openDeliveries = await tx.salesDelivery.findMany({
            where: {
                salesOrderId: args.salesOrderId,
                warehouseId: args.fromWarehouseId,
                status: { in: [SalesDeliveryStatus.DRAFT, SalesDeliveryStatus.READY, SalesDeliveryStatus.RETURNED] },
                lines: { some: { salesOrderLineId: { in: args.salesOrderLineIds } } },
            },
            include: {
                lines: { orderBy: { lineNo: 'asc' } },
                salesOrder: {
                    select: { orderNo: true, orderDate: true, customer: { select: { name: true } } },
                },
            },
        })
        if (!openDeliveries.length) return { moved: 0, split: 0 }
        const toWarehouse = await tx.warehouse.findUniqueOrThrow({
            where: { id: args.toWarehouseId },
            select: { name: true },
        })

        let moved = 0
        let split = 0
        for (const delivery of openDeliveries) {
            const movedLines = delivery.lines.filter((line) => movedLineIds.has(line.salesOrderLineId))
            const wholeDelivery = movedLines.length === delivery.lines.length

            // Chiếm lệnh trước khi sửa: kho vừa xác nhận xuất (đổi trạng thái/version) thì dừng,
            // không dời một lệnh đã ghi nhận.
            const claimed = await tx.salesDelivery.updateMany({
                where: { id: delivery.id, status: delivery.status, version: delivery.version },
                data: {
                    version: { increment: 1 },
                    ...(wholeDelivery ? { warehouseId: args.toWarehouseId } : {}),
                },
            })
            if (!claimed.count) {
                throw new ConflictException({
                    code: 'SALES_DELIVERY_CHANGED_DURING_TRANSFER',
                    message: `Lệnh xuất ${delivery.deliveryNo} vừa được kho xử lý — tải lại rồi nhận hàng chuyển kho lại.`,
                })
            }

            let target: { id: string; deliveryNo: string; version: number; status: SalesDeliveryStatus } = {
                id: delivery.id,
                deliveryNo: delivery.deliveryNo,
                version: delivery.version + 1,
                status: delivery.status,
            }
            if (wholeDelivery) {
                moved += 1
            } else {
                const created = await tx.salesDelivery.create({
                    data: {
                        deliveryNo: await this.nextDeliveryNo(tx, delivery.salesOrder.orderDate),
                        salesOrderId: args.salesOrderId,
                        withdrawalRequestId: delivery.withdrawalRequestId,
                        salesOrderAdjustmentId: delivery.salesOrderAdjustmentId,
                        warehouseId: args.toWarehouseId,
                        status: SalesDeliveryStatus.READY,
                        plannedAt: delivery.plannedAt,
                        vehiclePlate: delivery.vehiclePlate,
                        driverName: delivery.driverName,
                        vehicleId: delivery.vehicleId,
                        driverId: delivery.driverId,
                        createdById: args.actorId ?? null,
                        note: `Tách từ lệnh xuất ${delivery.deliveryNo}: ${args.reason}`,
                    },
                    select: { id: true, deliveryNo: true },
                })
                for (const [index, line] of movedLines.entries()) {
                    await tx.salesDeliveryLine.update({
                        where: { id: line.id },
                        data: { salesDeliveryId: created.id, lineNo: index + 1 },
                    })
                }
                await this.events.record(tx, {
                    entityType: 'SALES_DELIVERY',
                    entityId: delivery.id,
                    eventType: 'SPLIT_FOR_TRANSFER',
                    fromStatus: delivery.status,
                    toStatus: delivery.status,
                    actorId: args.actorId ?? null,
                    version: delivery.version + 1,
                    reason: args.reason,
                    metadata: {
                        movedToDeliveryId: created.id,
                        salesDeliveryLineIds: movedLines.map((line) => line.id),
                    },
                })
                target = {
                    id: created.id,
                    deliveryNo: created.deliveryNo,
                    version: 1,
                    status: SalesDeliveryStatus.READY,
                }
                split += 1
            }

            await this.events.record(tx, {
                entityType: 'SALES_DELIVERY',
                entityId: target.id,
                eventType: 'MOVE_WAREHOUSE',
                fromStatus: delivery.status,
                toStatus: target.status,
                actorId: args.actorId ?? null,
                version: target.version,
                reason: args.reason,
                metadata: {
                    fromWarehouseId: args.fromWarehouseId,
                    toWarehouseId: args.toWarehouseId,
                    ...(wholeDelivery ? {} : { splitFromDeliveryId: delivery.id }),
                },
            })
            if (target.status === SalesDeliveryStatus.READY) {
                await this.emitReady(tx, {
                    deliveryId: target.id,
                    deliveryNo: target.deliveryNo,
                    version: target.version,
                    warehouseId: args.toWarehouseId,
                    warehouseName: toWarehouse.name,
                    orderNo: delivery.salesOrder.orderNo,
                    customerName: delivery.salesOrder.customer.name,
                    vehiclePlate: delivery.vehiclePlate ?? '',
                    excludeUserIds: [],
                })
            }
        }
        return { moved, split }
    }

    /**
     * Lệnh xuất BỔ SUNG cho phần khách tăng sau khi hàng đã xuất (phiếu điều chỉnh đã duyệt).
     * Hàng đã được giữ riêng trước khi gọi (reserveForSupplementary).
     */
    async createSupplementary(
        tx: Prisma.TransactionClient,
        args: {
            salesOrderId: string
            salesOrderAdjustmentId: string
            adjustmentNo: string
            warehouseId: string
            vehiclePlate: string | null
            driverName: string | null
            lines: Array<{
                salesOrderLineId: string
                ownerPartyId: string
                qty: Prisma.Decimal
                v15Qty: Prisma.Decimal | null
            }>
            actor: ScopedActor
        },
    ) {
        const order = await tx.salesOrder.findUniqueOrThrow({
            where: { id: args.salesOrderId },
            select: { orderNo: true, orderDate: true, customer: { select: { name: true } } },
        })
        const warehouse = await tx.warehouse.findUniqueOrThrow({
            where: { id: args.warehouseId },
            select: { name: true },
        })
        const delivery = await tx.salesDelivery.create({
            data: {
                deliveryNo: await this.nextDeliveryNo(tx, new Date()),
                salesOrderId: args.salesOrderId,
                salesOrderAdjustmentId: args.salesOrderAdjustmentId,
                warehouseId: args.warehouseId,
                status: SalesDeliveryStatus.READY,
                plannedAt: new Date(),
                vehiclePlate: args.vehiclePlate,
                driverName: args.driverName,
                note: `Xuất bổ sung theo phiếu điều chỉnh ${args.adjustmentNo}`,
                createdById: args.actor.userId,
                lines: {
                    create: args.lines.map((line, index) => ({
                        lineNo: index + 1,
                        salesOrderLineId: line.salesOrderLineId,
                        ownerPartyId: line.ownerPartyId,
                        plannedActualQty: line.qty,
                        plannedV15Qty: line.v15Qty,
                    })),
                },
            },
            select: { id: true, deliveryNo: true },
        })
        await this.events.record(tx, {
            entityType: 'SALES_DELIVERY',
            entityId: delivery.id,
            eventType: 'CREATE_SUPPLEMENTARY',
            toStatus: SalesDeliveryStatus.READY,
            actorId: args.actor.userId,
            version: 1,
            metadata: { salesOrderId: args.salesOrderId, salesOrderAdjustmentId: args.salesOrderAdjustmentId },
        })
        await this.emitReady(tx, {
            deliveryId: delivery.id,
            deliveryNo: delivery.deliveryNo,
            version: 1,
            warehouseId: args.warehouseId,
            warehouseName: warehouse.name,
            orderNo: order.orderNo,
            customerName: order.customer.name,
            vehiclePlate: args.vehiclePlate ?? '',
            excludeUserIds: [],
        })
        return delivery
    }

    private async emitReady(
        tx: Prisma.TransactionClient,
        args: {
            deliveryId: string
            deliveryNo: string
            version: number
            warehouseId: string
            warehouseName: string
            orderNo: string
            customerName: string
            vehiclePlate: string
            excludeUserIds: string[]
        },
    ) {
        const recipientUserIds = await this.scope.usersForWarehouse(args.warehouseId, [
            PERMISSIONS.sales.deliveryConfirm,
        ])
        await this.notificationOutbox.emit(
            {
                eventType: SALES_NOTIFICATION_EVENTS.DELIVERY_READY,
                aggregateType: 'SALES_DELIVERY',
                aggregateId: args.deliveryId,
                dedupeKey: `${SALES_NOTIFICATION_EVENTS.DELIVERY_READY}:${args.deliveryId}:v${args.version}`,
                payload: {
                    entityType: 'SALES_DELIVERY',
                    entityId: args.deliveryId,
                    workItemSourceType: 'SALES_DELIVERY',
                    workItemSourceId: args.deliveryId,
                    actionRequired: true,
                    sourceVersion: args.version,
                    // Đóng việc của phiên bản trước (Sale sửa lệnh bị trả, hoặc kho cũ khi lệnh chuyển
                    // sang kho khác) rồi mới giao lại cho người nhận hiện tại.
                    resolveWorkItems: deliveryTaskTargets(args.deliveryId, args.version),
                    deliveryNo: args.deliveryNo,
                    orderNo: args.orderNo,
                    customerName: args.customerName,
                    warehouseId: args.warehouseId,
                    warehouseName: args.warehouseName,
                    vehiclePlate: args.vehiclePlate,
                    recipientUserIds,
                    excludeUserIds: args.excludeUserIds,
                },
            },
            tx,
        )
    }

    async list(query: ListSalesDeliveriesQueryDto, actor: ScopedActor) {
        const page = Math.max(query.page ?? 1, 1)
        const limit = Math.min(Math.max(query.limit ?? 20, 1), 100)
        const allowed = this.scope.allowedWarehouseIds(actor)
        if (allowed !== null && query.warehouseId && !allowed.includes(query.warehouseId)) {
            return { items: [], total: 0, page, limit }
        }

        const where: Prisma.SalesDeliveryWhereInput = {
            status: query.status ? (query.status as SalesDeliveryStatus) : undefined,
            warehouseId: query.warehouseId ?? (allowed === null ? undefined : { in: allowed }),
            salesOrderId: query.salesOrderId ?? undefined,
            plannedAt:
                query.dateFrom || query.dateTo
                    ? {
                          gte: query.dateFrom ? new Date(query.dateFrom) : undefined,
                          lte: query.dateTo ? new Date(query.dateTo) : undefined,
                      }
                    : undefined,
        }
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.salesDelivery.findMany({
                where,
                include: deliveryDetailInclude,
                orderBy: [{ plannedAt: 'asc' }, { createdAt: 'asc' }],
                skip: (page - 1) * limit,
                take: limit,
            }),
            this.prisma.salesDelivery.count({ where }),
        ])
        return { items: rows, total, page, limit }
    }

    async detail(id: string, actor: ScopedActor) {
        const delivery = await this.prisma.salesDelivery.findUnique({
            where: { id },
            include: deliveryDetailInclude,
        })
        if (!delivery) throw new NotFoundException('SALES_DELIVERY_NOT_FOUND')
        this.scope.assertCanAct(actor, delivery.warehouseId)
        return delivery
    }

    /**
     * The warehouse never edits sales data. Anything wrong (plate, driver, warehouse,
     * product, quantity) goes back to sales with a reason (spec v1.2 §8.1).
     */
    async returnToSales(id: string, dto: ReturnSalesDeliveryDto, actor: ScopedActor) {
        const reason = dto.reason?.trim()
        if (!reason) {
            throw new BadRequestException({
                code: 'RETURN_REASON_REQUIRED',
                message: 'Trả lại chỉnh sửa bắt buộc nhập lý do.',
            })
        }
        await this.prisma.$transaction(async (tx) => {
            const delivery = await tx.salesDelivery.findUnique({
                where: { id },
                include: {
                    warehouse: { select: { id: true, name: true } },
                    salesOrder: {
                        select: {
                            id: true,
                            orderNo: true,
                            createdById: true,
                            submittedById: true,
                            customer: { select: { name: true } },
                        },
                    },
                },
            })
            if (!delivery) throw new NotFoundException('SALES_DELIVERY_NOT_FOUND')
            this.scope.assertCanAct(actor, delivery.warehouseId)
            if (delivery.status !== SalesDeliveryStatus.READY) {
                throw new BadRequestException({
                    code: 'SALES_DELIVERY_NOT_READY',
                    message: 'Chỉ trả lại được lệnh xuất đang chờ kho xử lý.',
                })
            }

            const nextVersion = delivery.version + 1
            await tx.salesDelivery.update({
                where: { id },
                data: {
                    status: SalesDeliveryStatus.RETURNED,
                    returnedReason: reason,
                    returnedById: actor.userId,
                    returnedAt: new Date(),
                    version: { increment: 1 },
                },
            })
            await this.events.record(tx, {
                entityType: 'SALES_DELIVERY',
                entityId: id,
                eventType: 'RETURN',
                fromStatus: SalesDeliveryStatus.READY,
                toStatus: SalesDeliveryStatus.RETURNED,
                actorId: actor.userId,
                reason,
                version: nextVersion,
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.DELIVERY_RETURNED,
                    aggregateType: 'SALES_DELIVERY',
                    aggregateId: id,
                    // Version in the key so a second return raises a fresh task (spec v1.2 §13).
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.DELIVERY_RETURNED}:${id}:v${nextVersion}`,
                    payload: {
                        entityType: 'SALES_DELIVERY',
                        entityId: id,
                        workItemSourceType: 'SALES_DELIVERY_FIX',
                        workItemSourceId: id,
                        actionRequired: true,
                        sourceVersion: nextVersion,
                        // Kho đã trả lệnh: việc "xác nhận xuất" của kho đóng lại.
                        resolveWorkItems: [deliveryTaskTargets(id, nextVersion)[0]],
                        deliveryNo: delivery.deliveryNo,
                        orderNo: delivery.salesOrder.orderNo,
                        customerName: delivery.salesOrder.customer.name,
                        warehouseName: delivery.warehouse.name,
                        returnedReason: reason,
                        recipientUserIds: [
                            delivery.salesOrder.createdById,
                            delivery.salesOrder.submittedById,
                        ].filter((value): value is string => !!value),
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
            await this.status.recompute(tx, delivery.salesOrderId)
        })
        return this.detail(id, actor)
    }

    /** Sales fixed what the warehouse flagged and hands the job back. */
    async resend(id: string, actor: ScopedActor) {
        await this.prisma.$transaction(async (tx) => {
            const delivery = await tx.salesDelivery.findUnique({
                where: { id },
                include: {
                    warehouse: { select: { id: true, name: true } },
                    salesOrder: {
                        select: { orderNo: true, customer: { select: { name: true } } },
                    },
                },
            })
            if (!delivery) throw new NotFoundException('SALES_DELIVERY_NOT_FOUND')
            if (delivery.status !== SalesDeliveryStatus.RETURNED) {
                throw new BadRequestException({
                    code: 'SALES_DELIVERY_NOT_RETURNED',
                    message: 'Chỉ gửi lại được lệnh xuất kho đã trả lại.',
                })
            }
            const nextVersion = delivery.version + 1
            await tx.salesDelivery.update({
                where: { id },
                data: {
                    status: SalesDeliveryStatus.READY,
                    returnedReason: null,
                    returnedById: null,
                    returnedAt: null,
                    version: { increment: 1 },
                },
            })
            await this.events.record(tx, {
                entityType: 'SALES_DELIVERY',
                entityId: id,
                eventType: 'RESEND',
                fromStatus: SalesDeliveryStatus.RETURNED,
                toStatus: SalesDeliveryStatus.READY,
                actorId: actor.userId,
                version: nextVersion,
            })
            await this.emitReady(tx, {
                deliveryId: id,
                deliveryNo: delivery.deliveryNo,
                version: nextVersion,
                warehouseId: delivery.warehouseId,
                warehouseName: delivery.warehouse.name,
                orderNo: delivery.salesOrder.orderNo,
                customerName: delivery.salesOrder.customer.name,
                vehiclePlate: delivery.vehiclePlate ?? '',
                excludeUserIds: actor.userId ? [actor.userId] : [],
            })
            await this.status.recompute(tx, delivery.salesOrderId)
        })
        return this.detail(id, actor)
    }

    /** FIFO proposal for the warehouse screen; the warehouse may pick different lots. */
    async fifoSuggestion(id: string, actor: ScopedActor) {
        const delivery = await this.detail(id, actor)
        const lines = await this.prisma.$transaction(async (tx) =>
            Promise.all(
                delivery.lines.map(async (line: any) => {
                    const plannedQty = new Prisma.Decimal(line.plannedActualQty)
                    const result = await this.issuePosting.suggestAllocations(tx, {
                        warehouseId: delivery.warehouseId,
                        productId: line.orderLine.productId,
                         ownerPartyId: line.ownerPartyId,
                         salesOrderLineId: line.orderLine.id,
                         supplySource: line.orderLine.supplySource,
                         actualQty: plannedQty,
                    })
                    return {
                        salesDeliveryLineId: line.id,
                        lineNo: line.lineNo,
                        productId: line.orderLine.productId,
                        productName: line.orderLine.product.name,
                        plannedActualQty: plannedQty.toString(),
                        ...result,
                    }
                }),
            ),
        )
        return { salesDeliveryId: id, deliveryNo: delivery.deliveryNo, lines }
    }

    /**
     * Xác nhận nhanh: ghi sổ ngay theo số kế hoạch và đúng phương án lô hệ thống đề xuất,
     * không mở form. Dùng cho trường hợp phổ biến là thực xuất đúng bằng kế hoạch — đơn đã
     * được duyệt và giữ lô từ trước nên không có gì để khai thêm.
     *
     * Chạy tuần tự và bắt lỗi từng lệnh: một lệnh hỏng (hết tồn, người khác vừa xác nhận)
     * không được kéo đổ những lệnh còn lại. Lệnh hỏng vẫn nằm nguyên trong hàng đợi để kho
     * mở form xử lý tay.
     */
    async quickConfirm(dto: QuickConfirmSalesDeliveriesDto, actor: ScopedActor) {
        const ids = [...new Set(dto.ids)]
        const rows = await this.prisma.salesDelivery.findMany({
            where: { id: { in: ids } },
            select: { id: true, deliveryNo: true },
        })
        const deliveryNoById = new Map(rows.map((row) => [row.id, row.deliveryNo]))

        const results: Array<{
            id: string
            deliveryNo: string | null
            ok: boolean
            code?: string
            message?: string
        }> = []
        for (const id of ids) {
            const deliveryNo = deliveryNoById.get(id) ?? null
            try {
                const plan = await this.fifoSuggestion(id, actor)
                const shortLine = plan.lines.find((line) =>
                    new Prisma.Decimal(line.shortageQty).greaterThan(0),
                )
                if (shortLine) {
                    throw new BadRequestException({
                        code: 'SALES_DELIVERY_QUICK_CONFIRM_SHORTAGE',
                        message: `Dòng ${shortLine.lineNo} còn thiếu ${shortLine.shortageQty} chưa có lô để xuất — mở form để xử lý.`,
                    })
                }
                await this.confirm(
                    id,
                    {
                        issuedAt: dto.issuedAt,
                        lines: plan.lines.map((line) => ({
                            salesDeliveryLineId: line.salesDeliveryLineId,
                            actualQty: Number(line.plannedActualQty),
                            allocations: line.suggestion.map((row) => ({
                                inventoryLotId: row.inventoryLotId,
                                actualQty: Number(row.actualQty),
                            })),
                        })),
                    },
                    actor,
                )
                results.push({ id, deliveryNo, ok: true })
            } catch (error) {
                // Lỗi nghiệp vụ của Nest gói code/message trong response — lấy đúng chỗ đó
                // để kho đọc được lý do, thay vì nhận một câu chung chung.
                const payload =
                    error instanceof HttpException
                        ? (error.getResponse() as Record<string, unknown>)
                        : null
                results.push({
                    id,
                    deliveryNo,
                    ok: false,
                    code: typeof payload?.code === 'string' ? payload.code : undefined,
                    message:
                        typeof payload?.message === 'string'
                            ? payload.message
                            : error instanceof Error
                              ? error.message
                              : 'Không xác nhận được lệnh xuất.',
                })
            }
        }

        return {
            confirmed: results.filter((row) => row.ok).length,
            failed: results.filter((row) => !row.ok).length,
            results,
        }
    }

    /**
     * The warehouse confirms what actually left. One transaction covers hold consumption,
     * stock posting, cost consumption and every status change (spec v1.2 §8.2).
     */
    async confirm(id: string, dto: ConfirmSalesDeliveryDto, actor: ScopedActor) {
        const effectiveAt = dto.issuedAt ? new Date(dto.issuedAt) : new Date()
        if (Number.isNaN(effectiveAt.getTime())) throw new BadRequestException('ISSUED_AT_INVALID')

        const adjustmentStep = await this.prisma.$transaction(async (tx) => {
            // Chỉ một người được bước vào luồng xác nhận của cùng một lệnh. Dùng try-lock để
            // người bấm sau nhận 409 ngay, không phải chờ transaction của người đầu tiên.
            const lockKey = `sales-delivery-confirm:${id}`
            const [deliveryLock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`
                SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) AS acquired
            `
            if (!deliveryLock?.acquired) {
                throw new ConflictException({
                    code: 'SALES_DELIVERY_CONFIRM_IN_PROGRESS',
                    message: 'Lệnh xuất đang được người khác xác nhận. Vui lòng tải lại trạng thái lệnh.',
                })
            }

            // Phải đọc trạng thái sau khi đã giữ khóa; dữ liệu đọc trước khóa có thể đã cũ.
            const delivery = await tx.salesDelivery.findUnique({
                where: { id },
                include: {
                    warehouse: { select: { name: true } },
                    salesOrder: {
                        select: {
                            id: true,
                            orderNo: true,
                            kind: true,
                            createdById: true,
                            submittedById: true,
                            customer: { select: { name: true } },
                        },
                    },
                    lines: { select: { id: true, lineNo: true, salesOrderLineId: true } },
                },
            })
            if (!delivery) throw new NotFoundException('SALES_DELIVERY_NOT_FOUND')
            this.scope.assertCanAct(actor, delivery.warehouseId)
            if (delivery.status === SalesDeliveryStatus.POSTED) {
                throw new ConflictException({
                    code: 'SALES_DELIVERY_ALREADY_CONFIRMED',
                    message: 'Lệnh xuất đã được người khác xác nhận trước đó.',
                })
            }
            if (delivery.status !== SalesDeliveryStatus.READY) {
                throw new BadRequestException({
                    code: 'SALES_DELIVERY_NOT_READY',
                    message: 'Chỉ xác nhận được lệnh xuất đang chờ kho xử lý.',
                })
            }

            // Đơn đang chờ bù (hàng giữ đã được phân bổ lại cho đơn khác): thử bù ngay bằng tồn
            // tự do trước khi xuất. Phải làm trước khi dòng đơn bị đánh dấu "đã xuất" bên dưới.
            if (!delivery.withdrawalRequestId) {
                await this.reservations.topUpIfAwaitingBackfill(tx, delivery.salesOrderId, actor)
            }

            // A SINGLE order line may only be fulfilled once. The conditional update IS the
            // constraint (spec v1.2 P0-2) — zero rows affected means someone got there first.
            // Lệnh xuất BỔ SUNG (phần khách tăng đã duyệt) được miễn: dòng đã có lần xuất
            // chính, đây là phần thêm, không phải xuất lại.
            if (delivery.salesOrder.kind === SalesOrderKind.SINGLE) {
                for (const line of delivery.salesOrderAdjustmentId ? [] : delivery.lines) {
                    const claimed = await tx.salesOrderLine.updateMany({
                        where: { id: line.salesOrderLineId, effectiveDeliveryLineId: null },
                        data: { effectiveDeliveryLineId: line.id },
                    })
                    if (!claimed.count) {
                        throw new ConflictException({
                            code: 'SALES_ORDER_LINE_ALREADY_ISSUED',
                            message: `Dòng ${line.lineNo} của đơn đã có lần xuất thành công — đơn lấy 1 lần không xuất lại.`,
                        })
                    }
                }
                await this.reservations.reallocateSingleDelivery(tx, id, dto.lines, actor)
            }

            await this.issuePosting.post(tx, {
                salesDeliveryId: id,
                lines: dto.lines.map((line) => ({
                    salesDeliveryLineId: line.salesDeliveryLineId,
                    actualQty: line.actualQty,
                    v15Qty: line.v15Qty ?? null,
                    temperatureC: line.temperatureC ?? null,
                    vcf: line.vcf ?? null,
                    allocations: line.allocations.map((allocation) => ({
                        inventoryLotId: allocation.inventoryLotId,
                        actualQty: allocation.actualQty,
                        v15Qty: allocation.v15Qty ?? null,
                    })),
                })),
                issueDocNo: dto.issueDocNo,
                effectiveAt,
                actorId: actor.userId,
            })

            const nextVersion = delivery.version + 1
            const posted = await tx.salesDelivery.updateMany({
                where: {
                    id,
                    status: SalesDeliveryStatus.READY,
                    version: delivery.version,
                },
                data: {
                    status: SalesDeliveryStatus.POSTED,
                    issueDocNo: dto.issueDocNo?.trim() || null,
                    sourceFileName: dto.sourceFileName?.trim() || null,
                    sourceFileUrl: dto.sourceFileUrl?.trim() || null,
                    deliveredAt: effectiveAt,
                    confirmedById: actor.userId,
                    confirmedAt: new Date(),
                    version: { increment: 1 },
                },
            })
            if (posted.count !== 1) {
                throw new ConflictException({
                    code: 'SALES_DELIVERY_CONFIRM_CONFLICT',
                    message: 'Trạng thái lệnh xuất vừa thay đổi bởi người khác. Vui lòng tải lại.',
                })
            }
            await this.events.record(tx, {
                entityType: 'SALES_DELIVERY',
                entityId: id,
                eventType: 'POST',
                fromStatus: SalesDeliveryStatus.READY,
                toStatus: SalesDeliveryStatus.POSTED,
                actorId: actor.userId,
                version: nextVersion,
                metadata: { issueDocNo: dto.issueDocNo ?? null },
            })

            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.DELIVERY_POSTED,
                    aggregateType: 'SALES_DELIVERY',
                    aggregateId: id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.DELIVERY_POSTED}:${id}:v${nextVersion}`,
                    payload: {
                        entityType: 'SALES_DELIVERY',
                        entityId: id,
                        // Closes the warehouse task raised by sales.delivery.ready.
                        resolvedActions: ['CONFIRM_SALES_DELIVERY'],
                        workItemSourceType: 'SALES_DELIVERY',
                        workItemSourceId: id,
                        sourceVersion: nextVersion,
                        deliveryNo: delivery.deliveryNo,
                        orderNo: delivery.salesOrder.orderNo,
                        customerName: delivery.salesOrder.customer.name,
                        warehouseName: delivery.warehouse.name,
                        // Chỉ người đối soát cần biết (bước tiếp theo của họ). Sale theo dõi đơn qua
                        // các mốc "đã duyệt" và "đã phát hành hóa đơn", không cần thêm tin này.
                        recipientPermissionCodes: [PERMISSIONS.sales.reconcile],
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
            // A lot draw only counts as drawn once the warehouse confirms it (nguyên tắc 7).
            if (delivery.withdrawalRequestId) {
                for (const line of dto.lines) {
                    const deliveryLine = delivery.lines.find(
                        (row) => row.id === line.salesDeliveryLineId,
                    )
                    if (!deliveryLine) continue
                    await this.lots.applyIssued(
                        tx,
                        deliveryLine.salesOrderLineId,
                        new Prisma.Decimal(line.actualQty),
                        actor.userId,
                    )
                }
                await this.withdrawals.onDeliveryPosted(tx, delivery.withdrawalRequestId)
            }

            // Build the reconciliation before recomputing status: whether the document may
            // move on to invoicing depends on it (spec v1.2 §4.1). A draw reconciles against
            // its withdrawal request, a SINGLE against the order.
            const reconTarget = delivery.withdrawalRequestId
                ? { withdrawalRequestId: delivery.withdrawalRequestId }
                : { salesOrderId: delivery.salesOrderId }
            await this.reconciliation.syncForTarget(tx, reconTarget, actor.userId)
            await this.reconciliation.notifyVariance(tx, reconTarget, actor.userId)
            await this.status.recompute(tx, delivery.salesOrderId)
            // Lệnh xuất bổ sung xong → cập nhật phần kho của phiếu điều chỉnh.
            return delivery.salesOrderAdjustmentId
                ? { adjustmentId: delivery.salesOrderAdjustmentId, ...(await syncAdjustmentWarehouseState(tx, delivery.salesOrderAdjustmentId)) }
                : null
        })
        // Hóa đơn điều chỉnh đi theo số THỰC XUẤT, nên chỉ dựng sau khi kho xác nhận. Lỗi ở
        // đây (ví dụ đối soát chưa xong) không làm hỏng lần xác nhận — kế toán bấm tay sau.
        if (adjustmentStep?.needsInvoiceDraft) {
            await this.tryDraftAdjustmentInvoice(adjustmentStep.adjustmentId, actor)
        }
        return this.detail(id, actor)
    }

    /** Dựng hóa đơn điều chỉnh nháp sau khi phần kho của phiếu điều chỉnh đã xong. */
    private async tryDraftAdjustmentInvoice(salesOrderAdjustmentId: string, actor: ScopedActor) {
        try {
            await this.invoices.createAdjustmentDrafts(salesOrderAdjustmentId, actor)
        } catch (error) {
            this.logger.warn(
                `Chưa tự dựng được hóa đơn điều chỉnh cho phiếu ${salesOrderAdjustmentId}: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
    }

    /**
     * Correction after a successful issue (spec v1.2 §9): reverse stock and cost, free the
     * SINGLE line so a revision can post, and optionally raise that revision. The old hold
     * keeps its CONSUMED history — the revision takes a new one (P0-5).
     */
    async voidPosted(id: string, dto: VoidSalesDeliveryDto, actor: ScopedActor) {
        const reason = dto.reason?.trim()
        if (!reason) {
            throw new BadRequestException({
                code: 'VOID_REASON_REQUIRED',
                message: 'Hủy lệnh xuất đã ghi nhận bắt buộc nhập lý do.',
            })
        }
        const voided = await this.prisma.$transaction(async (tx) => {
            const delivery = await tx.salesDelivery.findUnique({
                where: { id },
                include: {
                    salesOrder: { select: { id: true, kind: true, orderDate: true } },
                    lines: true,
                },
            })
            if (!delivery) throw new NotFoundException('SALES_DELIVERY_NOT_FOUND')
            this.scope.assertCanAct(actor, delivery.warehouseId)
            if (delivery.status !== SalesDeliveryStatus.POSTED) {
                throw new BadRequestException({
                    code: 'SALES_DELIVERY_NOT_POSTED',
                    message: 'Chỉ điều chỉnh được lệnh xuất đã ghi nhận thành công.',
                })
            }
            // A live invoice means the tax authority already holds a document for these
            // goods; un-issuing them behind its back would leave the two out of step. The
            // invoice must be cancelled or corrected first (spec v1.2 nguyên tắc 8, §9).
            const invoiceTarget = delivery.withdrawalRequestId
                ? { withdrawalRequestId: delivery.withdrawalRequestId }
                : { salesOrderId: delivery.salesOrderId }
            // Đang gửi MISA hoặc gửi lỗi cũng tính: lần thử lại sẽ hỏi MISA và có thể ghi
            // nhận một hóa đơn đã ra với số lượng của lệnh xuất sắp bị hủy.
            const liveInvoice = await tx.salesInvoice.findFirst({
                where: {
                    status: {
                        in: [
                            SalesInvoiceStatus.ISSUED,
                            SalesInvoiceStatus.PENDING_ISSUE,
                            SalesInvoiceStatus.ISSUE_FAILED,
                        ],
                    },
                    ...invoiceTarget,
                },
                select: { id: true, invoiceNoInternal: true, misaInvoiceNo: true, status: true },
            })
            if (liveInvoice) {
                throw new ConflictException({
                    code: 'SALES_DELIVERY_HAS_LIVE_INVOICE',
                    message: `Hóa đơn ${liveInvoice.misaInvoiceNo ?? liveInvoice.invoiceNoInternal} (${liveInvoice.status}) — phải hủy hoặc điều chỉnh hóa đơn trước khi sửa lệnh xuất.`,
                    salesInvoiceId: liveInvoice.id,
                })
            }
            // Đã có hàng trả về theo lệnh này thì đảo toàn bộ lệnh sẽ trả giá vốn/tồn thêm lần
            // nữa. Phải hủy phiếu nhập trả chưa nhận, hoặc xử lý bằng phiếu nhập trả tiếp theo.
            const liveReturn = await tx.salesReturn.findFirst({
                where: { salesDeliveryId: id, status: { not: SalesReturnStatus.CANCELLED } },
                select: { returnNo: true, status: true },
            })
            if (liveReturn) {
                throw new ConflictException({
                    code: 'SALES_DELIVERY_HAS_RETURN',
                    message: `Lệnh xuất đã có phiếu nhập trả ${liveReturn.returnNo} (${liveReturn.status}) — không hủy lệnh xuất được nữa.`,
                })
            }

            const now = new Date()
            // Hóa đơn nháp dựng từ lượng thực xuất của lệnh này. Không hủy thì lần "Lập hóa
            // đơn" sau trả lại đúng bản nháp cũ và phát hành với số lượng đã bị hủy.
            await tx.salesInvoice.updateMany({
                where: { status: SalesInvoiceStatus.DRAFT, ...invoiceTarget },
                data: {
                    status: SalesInvoiceStatus.CANCELLED,
                    cancelledAt: now,
                    cancelledById: actor.userId,
                    cancelReason: `Hủy lệnh xuất ${delivery.deliveryNo}: ${reason}`,
                    version: { increment: 1 },
                },
            })
            await this.issuePosting.reverse(tx, {
                salesDeliveryId: id,
                effectiveAt: now,
                actorId: actor.userId,
            })

            // Free the SINGLE fulfilment pointer so the revision may claim it.
            for (const line of delivery.lines) {
                await tx.salesOrderLine.updateMany({
                    where: { id: line.salesOrderLineId, effectiveDeliveryLineId: line.id },
                    data: { effectiveDeliveryLineId: null },
                })
            }

            // Undoing a draw gives the quantity back to the lot balance.
            if (delivery.withdrawalRequestId) {
                for (const line of delivery.lines) {
                    if (line.actualQty == null) continue
                    await this.lots.applyIssued(
                        tx,
                        line.salesOrderLineId,
                        new Prisma.Decimal(line.actualQty).negated(),
                        actor.userId,
                    )
                }
            }

            await tx.salesDelivery.update({
                where: { id },
                data: { status: SalesDeliveryStatus.VOIDED, version: { increment: 1 } },
            })
            await this.events.record(tx, {
                entityType: 'SALES_DELIVERY',
                entityId: id,
                eventType: 'VOID',
                fromStatus: SalesDeliveryStatus.POSTED,
                toStatus: SalesDeliveryStatus.VOIDED,
                actorId: actor.userId,
                reason,
                version: delivery.version + 1,
            })

            let createdRevisionId: string | null = null
            if (dto.createRevision) {
                const deliveryNo = await this.nextDeliveryNo(tx, delivery.salesOrder.orderDate)
                const revision = await tx.salesDelivery.create({
                    data: {
                        deliveryNo,
                        salesOrderId: delivery.salesOrderId,
                        // Lệnh bổ sung của một lần rút vẫn thuộc lần rút đó: ghi nhận xuất tiêu
                        // hàng giữ của phiếu rút, và đối soát/hóa đơn đi theo phiếu rút.
                        withdrawalRequestId: delivery.withdrawalRequestId,
                        // Lệnh bổ sung làm lại vẫn là phần tăng của cùng phiếu điều chỉnh.
                        salesOrderAdjustmentId: delivery.salesOrderAdjustmentId,
                        warehouseId: delivery.warehouseId,
                        status: SalesDeliveryStatus.READY,
                        plannedAt: delivery.plannedAt,
                        vehiclePlate: delivery.vehiclePlate,
                        driverName: delivery.driverName,
                        vehicleId: delivery.vehicleId,
                        driverId: delivery.driverId,
                        revisionOfId: delivery.id,
                        createdById: actor.userId,
                        note: `Điều chỉnh lệnh xuất ${delivery.deliveryNo}: ${reason}`,
                        lines: {
                            create: delivery.lines.map((line) => ({
                                lineNo: line.lineNo,
                                salesOrderLineId: line.salesOrderLineId,
                                ownerPartyId: line.ownerPartyId,
                                plannedActualQty: line.plannedActualQty,
                                plannedV15Qty: line.plannedV15Qty,
                            })),
                        },
                    },
                    select: { id: true },
                })
                createdRevisionId = revision.id
                await this.events.record(tx, {
                    entityType: 'SALES_DELIVERY',
                    entityId: revision.id,
                    eventType: 'CREATE_REVISION',
                    toStatus: SalesDeliveryStatus.READY,
                    actorId: actor.userId,
                    reason,
                    version: 1,
                    metadata: { revisionOfId: delivery.id },
                })
            }

            if (delivery.withdrawalRequestId) {
                await this.withdrawals.onDeliveryVoided(tx, delivery.withdrawalRequestId, createdRevisionId, actor)
            }
            if (delivery.salesOrderAdjustmentId) {
                // Hủy hẳn phần xuất bổ sung (không làm lại) = phần tăng không xảy ra: trả lượng
                // đặt của dòng về như trước khi tăng, để đơn khớp với hàng thật đã giao.
                if (!createdRevisionId) {
                    for (const line of delivery.lines) {
                        await tx.salesOrderLine.update({
                            where: { id: line.salesOrderLineId },
                            data: { orderedActualQty: { decrement: line.plannedActualQty } },
                        })
                    }
                }
                await syncAdjustmentWarehouseState(tx, delivery.salesOrderAdjustmentId)
            }
            // A revision needs its own hold before the warehouse can work on it (P0-5). Giữ lại
            // ngay trong CÙNG giao dịch đã trả hàng về tồn: tách sang giao dịch sau thì đơn
            // khác được duyệt chen vào giữa sẽ lấy mất đúng lượng hàng vừa trả về. Lần rút đã
            // tự giữ hàng dưới phiếu rút ở onDeliveryVoided.
            if (createdRevisionId && !delivery.withdrawalRequestId) {
                await this.reservations.reserveOrder(tx, delivery.salesOrderId, actor)
            }
            await this.status.recompute(tx, delivery.salesOrderId)
            return { createdRevisionId }
        })
        return { voidedId: id, revisionId: voided.createdRevisionId }
    }

    /** Cancel path: drop jobs that were never worked on. */
    async voidOpenDeliveries(tx: Prisma.TransactionClient, orderId: string, actor: ScopedActor, reason: string) {
        const open = await tx.salesDelivery.findMany({
            where: {
                salesOrderId: orderId,
                status: { in: [SalesDeliveryStatus.DRAFT, SalesDeliveryStatus.READY, SalesDeliveryStatus.RETURNED] },
            },
            select: { id: true, status: true, version: true },
        })
        for (const delivery of open) {
            await tx.salesDelivery.update({
                where: { id: delivery.id },
                data: { status: SalesDeliveryStatus.VOIDED, version: { increment: 1 } },
            })
            await this.events.record(tx, {
                entityType: 'SALES_DELIVERY',
                entityId: delivery.id,
                eventType: 'VOID',
                fromStatus: delivery.status,
                toStatus: SalesDeliveryStatus.VOIDED,
                actorId: actor.userId,
                reason,
                version: delivery.version + 1,
            })
        }
        // Lệnh hủy theo đơn: kho không còn gì để xuất, Sale không còn gì để sửa.
        await this.notificationOutbox.resolveWorkItems(
            open.flatMap((delivery) => deliveryTaskTargets(delivery.id)),
            tx,
        )
        return open.length
    }

    /** True when the order still has a posted delivery — blocks a plain cancel (§4.1). */
    async hasPostedDelivery(tx: Prisma.TransactionClient, orderId: string) {
        const posted = await tx.salesDelivery.count({
            where: { salesOrderId: orderId, status: SalesDeliveryStatus.POSTED },
        })
        return posted > 0
    }

    /** Orders whose warehouse work is done move on to reconciliation (GĐ 4). */
    async isFullyDelivered(tx: Prisma.TransactionClient, orderId: string) {
        const order = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            select: { status: true },
        })
        return order.status === SalesOrderStatus.DELIVERED
    }
}
