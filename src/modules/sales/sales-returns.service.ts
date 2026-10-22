import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { Prisma, SalesDeliveryStatus, SalesReturnStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { SALES_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesIssuePostingService } from 'src/modules/inventory/sales-issue-posting.service'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import { SalesWarehouseScopeService, ScopedActor } from './sales-warehouse-scope.service'
import { SalesOrderStatusService } from './sales-order-status.service'
import { SalesInvoicesService } from './sales-invoices.service'
import { syncAdjustmentWarehouseState } from './sales-adjustment-progress'
import { CancelSalesReturnDto, ConfirmSalesReturnDto, ListSalesReturnsQueryDto } from './dto/sales-return.dto'

const returnInclude = Prisma.validator<Prisma.SalesReturnInclude>()({
    warehouse: { select: { id: true, code: true, name: true } },
    delivery: { select: { id: true, deliveryNo: true, deliveredAt: true, vehiclePlate: true, driverName: true } },
    salesOrderAdjustment: { select: { id: true, adjustmentNo: true, reason: true } },
    salesOrder: {
        select: {
            id: true,
            orderNo: true,
            kind: true,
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
                    product: { select: { id: true, code: true, name: true, uom: true } },
                },
            },
            deliveryLine: { select: { id: true, actualQty: true, v15Qty: true } },
            lotAllocations: { include: { lot: { select: { id: true, lotNo: true } } } },
        },
    },
})

/**
 * Phiếu nhập hàng bán bị trả lại — khách GIẢM lượng sau khi hàng đã xuất.
 *
 * Sinh ra khi duyệt phiếu điều chỉnh; kho nhận hàng, xác nhận số thực nhận; hàng nhập lại
 * đúng các lô và đúng giá vốn đã xuất. Lượng đặt của đơn chỉ giảm theo số THỰC NHẬN lúc kho
 * xác nhận (hóa đơn đi theo hàng thật), nên hủy phiếu khi khách đổi ý không phải hoàn tác gì.
 */
@Injectable()
export class SalesReturnsService {
    private readonly logger = new Logger(SalesReturnsService.name)

    constructor(
        private readonly prisma: PrismaService,
        private readonly events: SalesWorkflowEventsService,
        private readonly scope: SalesWarehouseScopeService,
        private readonly issuePosting: SalesIssuePostingService,
        private readonly orderStatus: SalesOrderStatusService,
        private readonly invoices: SalesInvoicesService,
        private readonly notificationOutbox: NotificationOutboxService,
    ) {}

    private async nextReturnNo(tx: Prisma.TransactionClient, date: Date) {
        const period = `${String(date.getUTCFullYear()).slice(-2)}${String(date.getUTCMonth() + 1).padStart(2, '0')}`
        const sequence = await tx.documentSequence.upsert({
            where: { moduleCode_period: { moduleCode: 'SALES_RETURN', period } },
            create: { moduleCode: 'SALES_RETURN', period, currentNo: 1 },
            update: { currentNo: { increment: 1 } },
        })
        return `NT${period}${String(sequence.currentNo).padStart(4, '0')}`
    }

    /**
     * Lượng còn trả được của từng dòng xuất đã ghi nhận (dòng đơn đã cho): thực xuất trừ phần
     * đã nhận trả và phần đang chờ nhận trả. Lệnh mới nhất lên trước.
     */
    private async returnableDeliveryLines(tx: Prisma.TransactionClient, salesOrderLineId: string) {
        const lines = await tx.salesDeliveryLine.findMany({
            where: {
                salesOrderLineId,
                delivery: { status: SalesDeliveryStatus.POSTED, withdrawalRequestId: null },
            },
            include: {
                delivery: { select: { id: true, warehouseId: true, deliveredAt: true } },
                returnLines: {
                    where: { salesReturn: { status: { not: SalesReturnStatus.CANCELLED } } },
                    select: { requestedActualQty: true, actualQty: true, salesReturn: { select: { status: true } } },
                },
            },
        })
        return lines
            .map((line) => {
                const taken = line.returnLines.reduce(
                    (sum, row) =>
                        sum.plus(
                            row.salesReturn.status === SalesReturnStatus.POSTED
                                ? (row.actualQty ?? 0)
                                : row.requestedActualQty,
                        ),
                    new Prisma.Decimal(0),
                )
                return {
                    line,
                    returnable: Prisma.Decimal.max(new Prisma.Decimal(line.actualQty ?? 0).minus(taken), 0),
                }
            })
            .sort((a, b) => (b.line.delivery.deliveredAt?.getTime() ?? 0) - (a.line.delivery.deliveredAt?.getTime() ?? 0))
    }

    /** Tổng lượng còn trả được của một dòng đơn — phiếu điều chỉnh dùng để chặn giảm quá tay. */
    async returnableQty(tx: Prisma.TransactionClient, salesOrderLineId: string) {
        const rows = await this.returnableDeliveryLines(tx, salesOrderLineId)
        return rows.reduce((sum, row) => sum.plus(row.returnable), new Prisma.Decimal(0))
    }

    /**
     * Tạo phiếu nhập trả cho phần giảm của các dòng đã xuất (phiếu điều chỉnh đã duyệt).
     * Mỗi lệnh xuất gốc một phiếu — kho nhận hàng trả tại đúng kho đã xuất.
     */
    async createForAdjustment(
        tx: Prisma.TransactionClient,
        args: {
            salesOrderId: string
            salesOrderAdjustmentId: string
            adjustmentNo: string
            reason: string
            lines: Array<{ salesOrderLineId: string; lineNo: number; qty: Prisma.Decimal }>
            actor: ScopedActor
        },
    ) {
        const byDelivery = new Map<
            string,
            { warehouseId: string; lines: Array<{ salesOrderLineId: string; salesDeliveryLineId: string; qty: Prisma.Decimal }> }
        >()
        for (const request of args.lines) {
            const candidates = await this.returnableDeliveryLines(tx, request.salesOrderLineId)
            const available = candidates.reduce((sum, row) => sum.plus(row.returnable), new Prisma.Decimal(0))
            if (request.qty.greaterThan(available)) {
                throw new BadRequestException({
                    code: 'SALES_ADJUSTMENT_RETURN_EXCEEDS_ISSUED',
                    message: `Dòng ${request.lineNo}: giảm ${request.qty} nhưng chỉ còn ${available} đã xuất có thể nhận trả.`,
                })
            }
            let remaining = request.qty
            for (const { line, returnable } of candidates) {
                if (!remaining.greaterThan(0)) break
                if (!returnable.greaterThan(0)) continue
                const qty = Prisma.Decimal.min(remaining, returnable)
                const group = byDelivery.get(line.delivery.id) ?? { warehouseId: line.delivery.warehouseId, lines: [] }
                group.lines.push({ salesOrderLineId: request.salesOrderLineId, salesDeliveryLineId: line.id, qty })
                byDelivery.set(line.delivery.id, group)
                remaining = remaining.minus(qty)
            }
        }

        const order = await tx.salesOrder.findUniqueOrThrow({
            where: { id: args.salesOrderId },
            select: { orderNo: true, customer: { select: { name: true } } },
        })
        const created: string[] = []
        for (const [salesDeliveryId, group] of byDelivery) {
            const salesReturn = await tx.salesReturn.create({
                data: {
                    returnNo: await this.nextReturnNo(tx, new Date()),
                    salesOrderId: args.salesOrderId,
                    salesOrderAdjustmentId: args.salesOrderAdjustmentId,
                    salesDeliveryId,
                    warehouseId: group.warehouseId,
                    reason: args.reason,
                    createdById: args.actor.userId,
                    lines: {
                        create: group.lines.map((line, index) => ({
                            lineNo: index + 1,
                            salesOrderLineId: line.salesOrderLineId,
                            salesDeliveryLineId: line.salesDeliveryLineId,
                            requestedActualQty: line.qty,
                        })),
                    },
                },
                include: { warehouse: { select: { name: true } } },
            })
            await this.events.record(tx, {
                entityType: 'SALES_RETURN',
                entityId: salesReturn.id,
                eventType: 'CREATE',
                toStatus: SalesReturnStatus.PENDING,
                actorId: args.actor.userId,
                metadata: { salesOrderAdjustmentId: args.salesOrderAdjustmentId, salesDeliveryId },
            })
            const recipientUserIds = await this.scope.usersForWarehouse(group.warehouseId, [
                PERMISSIONS.sales.deliveryConfirm,
            ])
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.RETURN_REQUESTED,
                    aggregateType: 'SALES_RETURN',
                    aggregateId: salesReturn.id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.RETURN_REQUESTED}:${salesReturn.id}`,
                    payload: {
                        entityType: 'SALES_RETURN',
                        entityId: salesReturn.id,
                        workItemSourceType: 'SALES_RETURN',
                        workItemSourceId: salesReturn.id,
                        actionRequired: true,
                        returnNo: salesReturn.returnNo,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        warehouseName: salesReturn.warehouse.name,
                        adjustmentNo: args.adjustmentNo,
                        qtySummary: group.lines.map((line) => line.qty.toString()).join(' + '),
                        recipientUserIds,
                    },
                },
                tx,
            )
            created.push(salesReturn.id)
        }
        return created
    }

    async list(query: ListSalesReturnsQueryDto, actor: ScopedActor) {
        const page = Math.max(query.page ?? 1, 1)
        const limit = Math.min(Math.max(query.limit ?? 20, 1), 100)
        const allowed = this.scope.allowedWarehouseIds(actor)
        if (allowed !== null && query.warehouseId && !allowed.includes(query.warehouseId)) {
            return { items: [], total: 0, page, limit }
        }
        const where: Prisma.SalesReturnWhereInput = {
            status: query.status ?? undefined,
            warehouseId: query.warehouseId ?? (allowed === null ? undefined : { in: allowed }),
            salesOrderId: query.salesOrderId ?? undefined,
        }
        const [items, total] = await this.prisma.$transaction([
            this.prisma.salesReturn.findMany({
                where,
                include: returnInclude,
                orderBy: [{ createdAt: 'desc' }],
                skip: (page - 1) * limit,
                take: limit,
            }),
            this.prisma.salesReturn.count({ where }),
        ])
        return { items, total, page, limit }
    }

    async detail(id: string, actor?: ScopedActor) {
        const salesReturn = await this.prisma.salesReturn.findUnique({ where: { id }, include: returnInclude })
        if (!salesReturn) throw new NotFoundException('SALES_RETURN_NOT_FOUND')
        if (actor) {
            const allowed = this.scope.allowedWarehouseIds(actor)
            if (allowed !== null && !allowed.includes(salesReturn.warehouseId)) {
                throw new NotFoundException('SALES_RETURN_NOT_FOUND')
            }
        }
        return salesReturn
    }

    /** Kho nhận hàng: xác nhận số thực nhận, nhập lại đúng lô/giá vốn đã xuất. */
    async confirm(id: string, dto: ConfirmSalesReturnDto, actor: ScopedActor) {
        const receivedAt = dto.receivedAt ? new Date(dto.receivedAt) : new Date()
        if (Number.isNaN(receivedAt.getTime())) throw new BadRequestException('RECEIVED_AT_INVALID')

        const step = await this.prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "SalesReturn" WHERE "id" = ${id}::uuid FOR UPDATE`
            const salesReturn = await tx.salesReturn.findUnique({
                where: { id },
                include: {
                    lines: { include: { orderLine: { select: { orderedActualQty: true, orderedV15Qty: true } } } },
                    warehouse: { select: { name: true } },
                    salesOrder: { select: { id: true, orderNo: true, customer: { select: { name: true } } } },
                    salesOrderAdjustment: { select: { requestedById: true } },
                },
            })
            if (!salesReturn) throw new NotFoundException('SALES_RETURN_NOT_FOUND')
            this.scope.assertCanAct(actor, salesReturn.warehouseId)
            if (salesReturn.status !== SalesReturnStatus.PENDING) {
                throw new ConflictException({
                    code: 'SALES_RETURN_NOT_PENDING',
                    message: `Phiếu nhập trả ${salesReturn.returnNo} không còn chờ nhận hàng.`,
                })
            }
            const inputByLine = new Map(dto.lines.map((line) => [line.salesReturnLineId, line]))
            for (const line of salesReturn.lines) {
                if (!inputByLine.has(line.id)) {
                    throw new BadRequestException({
                        code: 'SALES_RETURN_LINE_MISSING',
                        message: `Thiếu số thực nhận cho dòng ${line.lineNo}.`,
                    })
                }
            }

            await this.issuePosting.postReturn(tx, {
                salesReturnId: id,
                lines: salesReturn.lines.map((line) => ({
                    salesReturnLineId: line.id,
                    actualQty: inputByLine.get(line.id)!.actualQty,
                    v15Qty: inputByLine.get(line.id)!.v15Qty ?? null,
                })),
                effectiveAt: receivedAt,
                actorId: actor.userId,
            })

            for (const line of salesReturn.lines) {
                const input = inputByLine.get(line.id)!
                const actualQty = new Prisma.Decimal(input.actualQty)
                await tx.salesReturnLine.update({
                    where: { id: line.id },
                    data: {
                        actualQty,
                        v15Qty: input.v15Qty == null ? null : new Prisma.Decimal(input.v15Qty),
                        temperatureC: input.temperatureC == null ? null : new Prisma.Decimal(input.temperatureC),
                    },
                })
                if (!actualQty.greaterThan(0)) continue
                // Đơn đi theo hàng thật: lượng đặt giảm đúng số kho đã nhận lại.
                const oldQty = new Prisma.Decimal(line.orderLine.orderedActualQty)
                const newQty = Prisma.Decimal.max(oldQty.minus(actualQty), 0)
                await tx.salesOrderLine.update({
                    where: { id: line.salesOrderLineId },
                    data: {
                        orderedActualQty: newQty,
                        orderedV15Qty:
                            line.orderLine.orderedV15Qty && oldQty.greaterThan(0)
                                ? new Prisma.Decimal(line.orderLine.orderedV15Qty).mul(newQty).div(oldQty)
                                : line.orderLine.orderedV15Qty,
                    },
                })
            }

            const updated = await tx.salesReturn.updateMany({
                where: { id, status: SalesReturnStatus.PENDING, version: salesReturn.version },
                data: {
                    status: SalesReturnStatus.POSTED,
                    receiptDocNo: dto.receiptDocNo?.trim() || null,
                    note: dto.note?.trim() || salesReturn.note,
                    receivedAt,
                    confirmedById: actor.userId,
                    confirmedAt: new Date(),
                    version: { increment: 1 },
                },
            })
            if (updated.count !== 1) {
                throw new ConflictException({
                    code: 'SALES_RETURN_CONFIRM_CONFLICT',
                    message: 'Phiếu nhập trả vừa được người khác xử lý. Vui lòng tải lại.',
                })
            }
            await this.events.record(tx, {
                entityType: 'SALES_RETURN',
                entityId: id,
                eventType: 'POST',
                fromStatus: SalesReturnStatus.PENDING,
                toStatus: SalesReturnStatus.POSTED,
                actorId: actor.userId,
                version: salesReturn.version + 1,
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.RETURN_POSTED,
                    aggregateType: 'SALES_RETURN',
                    aggregateId: id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.RETURN_POSTED}:${id}`,
                    payload: {
                        entityType: 'SALES_RETURN',
                        entityId: id,
                        workItemSourceType: 'SALES_RETURN',
                        workItemSourceId: id,
                        resolvedActions: ['CONFIRM_SALES_RETURN'],
                        returnNo: salesReturn.returnNo,
                        orderNo: salesReturn.salesOrder.orderNo,
                        customerName: salesReturn.salesOrder.customer.name,
                        warehouseName: salesReturn.warehouse.name,
                        qtySummary: dto.lines.map((line) => String(line.actualQty)).join(' + '),
                        recipientUserIds: salesReturn.salesOrderAdjustment?.requestedById
                            ? [salesReturn.salesOrderAdjustment.requestedById]
                            : [],
                        recipientPermissionCodes: [PERMISSIONS.sales.invoiceIssue],
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
            await this.orderStatus.recompute(tx, salesReturn.salesOrderId)
            return salesReturn.salesOrderAdjustmentId
                ? {
                      adjustmentId: salesReturn.salesOrderAdjustmentId,
                      ...(await syncAdjustmentWarehouseState(tx, salesReturn.salesOrderAdjustmentId)),
                  }
                : null
        })
        // Hóa đơn điều chỉnh giảm theo số THỰC NHẬN — chỉ dựng khi phần kho của phiếu đã xong.
        if (step?.needsInvoiceDraft) await this.tryDraftAdjustmentInvoice(step.adjustmentId, actor)
        return this.detail(id)
    }

    /** Khách đổi ý không trả nữa. Lượng đặt chưa từng bị giảm nên không phải hoàn tác gì. */
    async cancel(id: string, dto: CancelSalesReturnDto, actor: ScopedActor) {
        const reason = dto.reason?.trim()
        if (!reason) {
            throw new BadRequestException({
                code: 'CANCEL_REASON_REQUIRED',
                message: 'Hủy phiếu nhập trả bắt buộc nhập lý do.',
            })
        }
        const step = await this.prisma.$transaction(async (tx) => {
            const salesReturn = await tx.salesReturn.findUnique({
                where: { id },
                include: { salesOrder: { select: { orderNo: true } } },
            })
            if (!salesReturn) throw new NotFoundException('SALES_RETURN_NOT_FOUND')
            const updated = await tx.salesReturn.updateMany({
                where: { id, status: SalesReturnStatus.PENDING },
                data: {
                    status: SalesReturnStatus.CANCELLED,
                    cancelledAt: new Date(),
                    cancelledById: actor.userId,
                    cancelReason: reason,
                    version: { increment: 1 },
                },
            })
            if (!updated.count) {
                throw new ConflictException({
                    code: 'SALES_RETURN_NOT_PENDING',
                    message: `Phiếu nhập trả ${salesReturn.returnNo} không còn chờ nhận hàng — không hủy được.`,
                })
            }
            await this.events.record(tx, {
                entityType: 'SALES_RETURN',
                entityId: id,
                eventType: 'CANCEL',
                fromStatus: SalesReturnStatus.PENDING,
                toStatus: SalesReturnStatus.CANCELLED,
                actorId: actor.userId,
                reason,
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.RETURN_CANCELLED,
                    aggregateType: 'SALES_RETURN',
                    aggregateId: id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.RETURN_CANCELLED}:${id}`,
                    payload: {
                        entityType: 'SALES_RETURN',
                        entityId: id,
                        workItemSourceType: 'SALES_RETURN',
                        workItemSourceId: id,
                        resolvedActions: ['CONFIRM_SALES_RETURN'],
                        returnNo: salesReturn.returnNo,
                        orderNo: salesReturn.salesOrder.orderNo,
                        reasonSummary: reason,
                        recipientUserIds: await this.scope.usersForWarehouse(salesReturn.warehouseId, [
                            PERMISSIONS.sales.deliveryConfirm,
                        ]),
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
            return salesReturn.salesOrderAdjustmentId
                ? {
                      adjustmentId: salesReturn.salesOrderAdjustmentId,
                      ...(await syncAdjustmentWarehouseState(tx, salesReturn.salesOrderAdjustmentId)),
                  }
                : null
        })
        if (step?.needsInvoiceDraft) await this.tryDraftAdjustmentInvoice(step.adjustmentId, actor)
        return this.detail(id)
    }

    private async tryDraftAdjustmentInvoice(salesOrderAdjustmentId: string, actor: ScopedActor) {
        try {
            await this.invoices.createAdjustmentDrafts(salesOrderAdjustmentId, actor)
        } catch (error) {
            this.logger.warn(
                `Chưa tự dựng được hóa đơn điều chỉnh cho phiếu ${salesOrderAdjustmentId}: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
    }
}
