import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
    Prisma,
    ReservationStatus,
    SalesDeliveryStatus,
    SalesHoldReallocationStatus,
    SalesInvoiceStatus,
    SalesLotInvoiceMode,
    SalesOrderKind,
    SalesOrderStatus,
    SalesOrderSupplySource,
    SalesOversellStatus,
} from '@prisma/client'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { SalesDeliveriesService } from './sales-deliveries.service'
import { salesLineNetUnitPrice } from './sales-order-amount'
import { SalesOrderStatusService } from './sales-order-status.service'
import type { SalesActor } from './sales-order-workflow.service'
import { OPEN_HOLD_REALLOCATION_STATUSES, SalesReservationService } from './sales-reservation.service'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { SALES_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'

/** Trạng thái đơn mà lượng giữ của nó còn là hàng của công ty, chưa rời kho. */
const DONOR_ORDER_STATUSES: SalesOrderStatus[] = [
    SalesOrderStatus.CONFIRMED,
    SalesOrderStatus.PARTIALLY_RESERVED,
    SalesOrderStatus.RESERVED,
    SalesOrderStatus.WAREHOUSE_PROCESSING,
]

const LIVE_HOLD_STATUSES: ReservationStatus[] = [
    ReservationStatus.DRAFT,
    ReservationStatus.ACTIVE,
    ReservationStatus.PARTIALLY_RELEASED,
]

const REALLOCATION_INCLUDE = {
    donorOrder: {
        select: { id: true, orderNo: true, kind: true, customer: { select: { id: true, code: true, name: true } } },
    },
    recipientOrder: {
        select: { id: true, orderNo: true, kind: true, customer: { select: { id: true, code: true, name: true } } },
    },
    donorLine: {
        select: {
            id: true,
            unitPrice: true,
            discountAmount: true,
            transportFeeUnitPrice: true,
            product: { select: { id: true, code: true, name: true, uom: true } },
            issueWarehouse: { select: { id: true, code: true, name: true, legalEntity: { select: { partyId: true } } } },
        },
    },
    recipientLine: {
        select: { id: true, unitPrice: true, discountAmount: true, transportFeeUnitPrice: true },
    },
    lines: { orderBy: { lineNo: 'asc' as const }, include: { lot: { select: { lotNo: true } } } },
    backfills: { orderBy: { createdAt: 'asc' as const }, include: { lot: { select: { lotNo: true } } } },
} satisfies Prisma.SalesHoldReallocationInclude

type ReallocationRow = Prisma.SalesHoldReallocationGetPayload<{ include: typeof REALLOCATION_INCLUDE }>

type RecipientLineContext = {
    salesOrderId: string
    productId: string
    ownerPartyId: string
    supplySource: SalesOrderSupplySource
    preferredSupplierPartyId: string | null
    warehouseId: string | null
    warehouseAreaId: string | null
}

export type HoldDonorOption = {
    donorSalesOrderLineId: string
    donorSalesOrderId: string
    orderNo: string
    orderKind: SalesOrderKind
    customer: { id: string; code: string; name: string }
    heldQty: string
    /** Giá vốn bình quân của các lô đang giữ — mốc so sánh khi bù. */
    unitCost: string
    costIsProvisional: boolean
    lots: Array<{ inventoryLotId: string; lotNo: string; warehouseName: string; qty: string }>
    /** Đơn lấy 1 lần đã có lệnh xuất ở kho: lấy hàng sẽ khóa lệnh xuất đó tới khi bù đủ. */
    openDelivery: { deliveryNo: string; plannedAt: Date | null; vehiclePlate: string | null } | null
    /** Đơn lô đã xuất hóa đơn: hàng của khách đang gửi tại kho. */
    invoiced: boolean
    orderDate: Date
    /** Lần khách rút gần nhất (null = chưa rút lần nào) — đơn lâu chưa rút được gợi ý trước. */
    lastWithdrawalAt: Date | null
}

const LIVE_INVOICE_FILTER = { status: { notIn: [SalesInvoiceStatus.DRAFT, SalesInvoiceStatus.CANCELLED] } }

/** Đơn lô đã xuất hóa đơn (cả lô, hoặc có hóa đơn gắn thẳng vào đơn): hàng đã là của khách. */
function isInvoicedLot(order: { lotInvoiceMode: SalesLotInvoiceMode | null; invoices: Array<{ id: string }> }) {
    return order.lotInvoiceMode === SalesLotInvoiceMode.ON_CONFIRMATION || order.invoices.length > 0
}

/**
 * Phân bổ lại hàng giữ (bán hàng đang giữ cho đơn khác khi chưa xuất kho/hóa đơn).
 *
 * Hàng đang giữ cho đơn A vẫn là tồn của công ty cho tới khi xuất kho, nên người duyệt đơn B
 * được chuyển lượng giữ đó sang B. Đơn A thành "chờ bù"; mỗi lần hệ thống giữ lại được hàng
 * cho A (SalesReservationService.reserveOrder) thì lô mới được ghi là hàng bù kèm giá vốn.
 * Không có bút toán kho ở bước lấy hàng — hàng không rời bồn.
 */
@Injectable()
export class SalesHoldReallocationService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly inventory: InventoryCoreService,
        private readonly reservations: SalesReservationService,
        private readonly deliveries: SalesDeliveriesService,
        private readonly orderStatus: SalesOrderStatusService,
        private readonly events: SalesWorkflowEventsService,
        private readonly notificationOutbox: NotificationOutboxService,
    ) {}

    /** Lượng còn chờ bù của một phiếu. */
    private outstandingOf(row: { takenQty: Prisma.Decimal; backfilledQty: Prisma.Decimal; waivedQty: Prisma.Decimal }) {
        return Prisma.Decimal.max(new Prisma.Decimal(row.takenQty).minus(row.backfilledQty).minus(row.waivedQty), 0)
    }

    /**
     * Tổng lượng đang chờ bù của một mặt hàng tại một kho (hoặc khu vực kho). Tồn tự do ở đó
     * được ưu tiên cho các đơn này, nên "bán được" thực tế của đơn mới phải trừ con số này.
     */
    async owedQty(
        tx: Prisma.TransactionClient | PrismaService,
        scope: { productId: string; warehouseId?: string | null; warehouseAreaId?: string | null },
    ) {
        if (!scope.warehouseId && !scope.warehouseAreaId) return new Prisma.Decimal(0)
        const rows = await tx.salesHoldReallocation.findMany({
            where: {
                status: { in: OPEN_HOLD_REALLOCATION_STATUSES },
                donorLine: {
                    productId: scope.productId,
                    ...(scope.warehouseId
                        ? {
                              OR: [
                                  { issueWarehouseId: scope.warehouseId },
                                  { receivingWarehouseArea: { warehouses: { some: { id: scope.warehouseId } } } },
                              ],
                          }
                        : {
                              OR: [
                                  { receivingWarehouseAreaId: scope.warehouseAreaId },
                                  { issueWarehouse: { areaId: scope.warehouseAreaId } },
                              ],
                          }),
                },
            },
            select: { takenQty: true, backfilledQty: true, waivedQty: true },
        })
        return rows.reduce((sum, row) => sum.plus(this.outstandingOf(row)), new Prisma.Decimal(0))
    }

    /**
     * Hàng có thể dùng để bù trong thời gian tới tại kho của dòng đơn: hàng đã nhập còn chờ hóa
     * đơn NCC và tồn dự kiến chưa về. Bằng 0 nghĩa là chưa thấy nguồn bù nào.
     */
    private async incomingQty(tx: Prisma.TransactionClient, context: RecipientLineContext) {
        const warehouseScope = context.warehouseId
            ? { warehouseId: context.warehouseId }
            : { warehouse: { areaId: context.warehouseAreaId } }
        const [pending, expected] = await Promise.all([
            tx.inventoryPendingRelease.aggregate({
                where: {
                    ...warehouseScope,
                    productId: context.productId,
                    ownerPartyId: context.ownerPartyId,
                    status: { in: ['ACTIVE', 'PARTIALLY_RELEASED'] },
                },
                _sum: { activeActualQty: true },
            }),
            tx.expectedSupply.findMany({
                where: {
                    productId: context.productId,
                    ownerPartyId: context.ownerPartyId,
                    status: { in: ['OPEN', 'PARTIALLY_FULFILLED'] },
                    ...(context.warehouseId
                        ? { warehouseId: context.warehouseId }
                        : { OR: [{ warehouseAreaId: context.warehouseAreaId }, { warehouse: { areaId: context.warehouseAreaId } }] }),
                },
                select: { expectedActualQty: true, fulfilledActualQty: true },
            }),
        ])
        return {
            awaitingInvoiceQty: new Prisma.Decimal(pending._sum.activeActualQty ?? 0),
            expectedQty: expected.reduce(
                (sum, row) =>
                    sum.plus(Prisma.Decimal.max(new Prisma.Decimal(row.expectedActualQty).minus(row.fulfilledActualQty), 0)),
                new Prisma.Decimal(0),
            ),
        }
    }

    /**
     * Chọn mượn hàng khách gửi chỉ được khi quản lý Sale đã cho phép bán vượt cho đơn này
     * (hoặc chính người có quyền duyệt bán vượt chọn).
     */
    private assertMayPickDonors(order: { orderNo: string; oversellStatus: SalesOversellStatus | null }, actor: SalesActor) {
        if (order.oversellStatus === SalesOversellStatus.APPROVED) return
        if (actor.permissions?.includes(PERMISSIONS.sales.oversell)) return
        throw new BadRequestException({
            code: 'SALES_OVERSELL_NOT_APPROVED',
            message:
                order.oversellStatus === SalesOversellStatus.REQUESTED
                    ? `Đơn ${order.orderNo} đang chờ quản lý Sale duyệt bán vượt.`
                    : `Đơn ${order.orderNo} chưa được quản lý Sale cho phép bán vượt. Gửi yêu cầu bán vượt trước.`,
        })
    }

    /** Sale xin bán vượt khi kho không đủ hàng: gửi cho quản lý Sale (người có quyền duyệt bán vượt). */
    async requestOversell(orderId: string, note: string | null | undefined, actor: SalesActor) {
        return this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id: orderId },
                select: {
                    id: true,
                    orderNo: true,
                    kind: true,
                    status: true,
                    oversellStatus: true,
                    customer: { select: { name: true } },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            if (
                (order.kind !== SalesOrderKind.SINGLE && order.kind !== SalesOrderKind.LOT) ||
                (order.status !== SalesOrderStatus.DRAFT && order.status !== SalesOrderStatus.PENDING_REVIEW)
            ) {
                throw new BadRequestException({
                    code: 'SALES_OVERSELL_REQUEST_NOT_ALLOWED',
                    message: `Đơn ${order.orderNo} không còn ở bước nháp/chờ duyệt nên không xin bán vượt được.`,
                })
            }
            if (order.oversellStatus === SalesOversellStatus.APPROVED) {
                throw new BadRequestException({
                    code: 'SALES_OVERSELL_ALREADY_APPROVED',
                    message: `Đơn ${order.orderNo} đã được cho phép bán vượt.`,
                })
            }
            const trimmed = note?.trim() || null
            await tx.salesOrder.update({
                where: { id: order.id },
                data: {
                    oversellStatus: SalesOversellStatus.REQUESTED,
                    oversellRequestedAt: new Date(),
                    oversellRequestedBy: actor.userId,
                    oversellRequestNote: trimmed,
                    oversellDecidedAt: null,
                    oversellDecidedBy: null,
                    oversellDecisionNote: null,
                },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: order.id,
                eventType: 'OVERSELL_REQUESTED',
                actorId: actor.userId,
                metadata: { note: trimmed } as Prisma.InputJsonObject,
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ORDER_OVERSELL_REQUESTED,
                    aggregateType: 'SALES_ORDER',
                    aggregateId: order.id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_OVERSELL_REQUESTED}:${order.id}:${Date.now()}`,
                    payload: {
                        entityType: 'SALES_ORDER',
                        entityId: order.id,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        shortageSummary: 'Kho không đủ hàng, Sale xin mượn hàng khách gửi.',
                        note: trimmed ?? '—',
                        actionRequired: true,
                        recipientPermissionCodes: [PERMISSIONS.sales.oversell],
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
            return { oversellStatus: SalesOversellStatus.REQUESTED }
        })
    }

    /** Quản lý Sale cho phép / không cho phép bán vượt. Cho phép thì Sale mới chọn được hàng mượn. */
    async decideOversell(orderId: string, approve: boolean, note: string | null | undefined, actor: SalesActor) {
        return this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id: orderId },
                select: {
                    id: true,
                    orderNo: true,
                    status: true,
                    oversellStatus: true,
                    oversellRequestedBy: true,
                    createdById: true,
                    submittedById: true,
                    customer: { select: { name: true } },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            if (order.oversellStatus !== SalesOversellStatus.REQUESTED) {
                throw new BadRequestException({
                    code: 'SALES_OVERSELL_NOT_REQUESTED',
                    message: `Đơn ${order.orderNo} không có yêu cầu bán vượt đang chờ duyệt.`,
                })
            }
            const trimmed = note?.trim() || null
            const status = approve ? SalesOversellStatus.APPROVED : SalesOversellStatus.REJECTED
            await tx.salesOrder.update({
                where: { id: order.id },
                data: {
                    oversellStatus: status,
                    oversellDecidedAt: new Date(),
                    oversellDecidedBy: actor.userId,
                    oversellDecisionNote: trimmed,
                },
            })
            if (!approve) {
                // Không cho phép thì bỏ luôn các lựa chọn mượn hàng (nếu có) của đơn.
                await tx.salesHoldReallocation.updateMany({
                    where: { recipientSalesOrderId: order.id, status: SalesHoldReallocationStatus.PLANNED },
                    data: { status: SalesHoldReallocationStatus.CANCELLED, closedAt: new Date() },
                })
            }
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: order.id,
                eventType: approve ? 'OVERSELL_APPROVED' : 'OVERSELL_REJECTED',
                actorId: actor.userId,
                metadata: { note: trimmed } as Prisma.InputJsonObject,
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ORDER_OVERSELL_DECIDED,
                    aggregateType: 'SALES_ORDER',
                    aggregateId: order.id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_OVERSELL_DECIDED}:${order.id}:${Date.now()}`,
                    payload: {
                        entityType: 'SALES_ORDER',
                        entityId: order.id,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        decisionLabel: approve ? 'được cho phép bán vượt' : 'không được bán vượt',
                        decisionHint: approve
                            ? 'Mở đơn để chọn mượn hàng khách gửi (đơn lô chưa rút).'
                            : 'Đơn chưa duyệt được khi kho còn thiếu hàng.',
                        note: trimmed ? `Ghi chú: ${trimmed}` : '',
                        actionRequired: approve,
                        recipientUserIds: [
                            ...new Set(
                                [order.oversellRequestedBy, order.createdById, order.submittedById].filter(
                                    (value): value is string => !!value,
                                ),
                            ),
                        ],
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
            return { oversellStatus: status }
        })
    }

    private async nextReallocationNo(tx: Prisma.TransactionClient, date: Date) {
        const period = `${String(date.getUTCFullYear()).slice(-2)}${String(date.getUTCMonth() + 1).padStart(2, '0')}`
        const sequence = await tx.documentSequence.upsert({
            where: { moduleCode_period: { moduleCode: 'SALES_HOLD_REALLOCATION', period } },
            create: { moduleCode: 'SALES_HOLD_REALLOCATION', period, currentNo: 1 },
            update: { currentNo: { increment: 1 } },
        })
        return `PB${period}${String(sequence.currentNo).padStart(4, '0')}`
    }

    private async recipientContext(tx: Prisma.TransactionClient, salesOrderLineId: string) {
        const line = await tx.salesOrderLine.findUnique({
            where: { id: salesOrderLineId },
            include: {
                product: { select: { name: true } },
                salesOrder: {
                    select: {
                        id: true,
                        orderNo: true,
                        kind: true,
                        status: true,
                        oversellStatus: true,
                        legalEntity: { select: { partyId: true } },
                    },
                },
            },
        })
        if (!line) throw new NotFoundException('SALES_ORDER_LINE_NOT_FOUND')
        const context: RecipientLineContext = {
            salesOrderId: line.salesOrderId,
            productId: line.productId,
            ownerPartyId: line.salesOrder.legalEntity.partyId,
            supplySource: line.supplySource,
            preferredSupplierPartyId: line.preferredSupplierPartyId,
            warehouseId: line.issueWarehouseId,
            warehouseAreaId: line.receivingWarehouseAreaId,
        }
        return { line, context }
    }

    /**
     * Hàng lấy được khi bán vượt: phần khách ĐƠN LÔ chưa rút, cùng mặt hàng, cùng kho (hoặc khu
     * vực kho), cùng nguồn TP/NCC — kể cả lô đã xuất hóa đơn (bán hàng khách gửi rồi mua/chuyển
     * về bù là cách kinh doanh thực tế). Đơn lẻ không bao giờ bị lấy: giao ngay và đã có xe.
     * Lượng đang giữ cho một lần rút đã duyệt cũng bị loại: kho sắp xuất phần đó.
     */
    private async eligibleHoldLines(
        tx: Prisma.TransactionClient,
        context: RecipientLineContext,
        donorSalesOrderLineId?: string,
    ) {
        if (!context.warehouseId && !context.warehouseAreaId) return []
        return tx.inventoryReservationLine.findMany({
            where: {
                activeActualQty: { gt: 0 },
                productId: context.productId,
                ownerPartyId: context.ownerPartyId,
                ...(context.warehouseId
                    ? { warehouseId: context.warehouseId }
                    : { warehouse: { areaId: context.warehouseAreaId } }),
                salesOrderLineId: donorSalesOrderLineId ?? { not: null },
                withdrawalRequestLineId: null,
                inventoryLotId: { not: null },
                lot: {
                    releaseCode: context.supplySource,
                    supplierPartyId: context.preferredSupplierPartyId ?? { not: null },
                },
                reservation: {
                    withdrawalRequestId: null,
                    status: { in: LIVE_HOLD_STATUSES },
                    salesOrderId: { not: context.salesOrderId },
                    salesOrder: {
                        kind: SalesOrderKind.LOT,
                        status: { in: DONOR_ORDER_STATUSES },
                    },
                },
            },
            include: {
                lot: { select: { id: true, lotNo: true, receivedAt: true } },
                warehouse: { select: { id: true, name: true } },
                salesOrderLine: {
                    select: {
                        id: true,
                        salesOrder: {
                            select: {
                                id: true,
                                orderNo: true,
                                kind: true,
                                orderDate: true,
                                lotInvoiceMode: true,
                                invoices: { where: LIVE_INVOICE_FILTER, select: { id: true }, take: 1 },
                                customer: { select: { id: true, code: true, name: true } },
                            },
                        },
                    },
                },
            },
            orderBy: [{ lot: { receivedAt: 'asc' } }, { id: 'asc' }],
        })
    }

    /**
     * Danh sách đơn có thể lấy hàng cho một dòng đơn — hiển thị ở ô nguồn hàng khi duyệt — kèm
     * lượng hàng sắp có thể dùng để bù, để người duyệt biết đơn bị lấy phải chờ hay không.
     */
    async donorOptions(salesOrderLineId: string, actor: SalesActor) {
        return this.prisma.$transaction(async (tx) => {
            const { line, context } = await this.recipientContext(tx, salesOrderLineId)
            this.assertMayPickDonors(line.salesOrder, actor)
            const incoming = await this.incomingQty(tx, context)
            const owed = await this.owedQty(tx, context)
            const summary = {
                awaitingInvoiceQty: incoming.awaitingInvoiceQty.toString(),
                expectedQty: incoming.expectedQty.toString(),
                /** Lượng các đơn khác đang chờ bù tại đây — được ưu tiên hàng về trước. */
                alreadyOwedQty: owed.toString(),
            }
            const donors = await this.donorOptionsInTx(tx, context)
            return { donors, incoming: summary }
        })
    }

    private async donorOptionsInTx(tx: Prisma.TransactionClient, context: RecipientLineContext): Promise<HoldDonorOption[]> {
        {
            const holdLines = await this.eligibleHoldLines(tx, context)
            if (!holdLines.length) return []

            const byDonorLine = new Map<string, typeof holdLines>()
            for (const holdLine of holdLines) {
                const key = holdLine.salesOrderLineId as string
                byDonorLine.set(key, [...(byDonorLine.get(key) ?? []), holdLine])
            }
            const donorOrderIds = [...new Set(holdLines.map((row) => row.salesOrderLine!.salesOrder.id))]
            const lastWithdrawals = await tx.salesLotWithdrawalRequest.groupBy({
                by: ['salesOrderId'],
                where: { salesOrderId: { in: donorOrderIds }, status: { not: 'CANCELLED' } },
                _max: { requestDate: true },
            })
            const lastWithdrawalByOrder = new Map(
                lastWithdrawals.map((row) => [row.salesOrderId as string, row._max.requestDate]),
            )
            const openDeliveries = await tx.salesDelivery.findMany({
                where: {
                    salesOrderId: { in: donorOrderIds },
                    withdrawalRequestId: null,
                    status: { in: [SalesDeliveryStatus.DRAFT, SalesDeliveryStatus.READY, SalesDeliveryStatus.RETURNED] },
                },
                select: {
                    salesOrderId: true,
                    deliveryNo: true,
                    plannedAt: true,
                    vehiclePlate: true,
                    lines: { select: { salesOrderLineId: true } },
                },
            })

            const options: HoldDonorOption[] = []
            for (const [donorLineId, rows] of byDonorLine) {
                const order = rows[0].salesOrderLine!.salesOrder
                let heldQty = new Prisma.Decimal(0)
                let heldValue = new Prisma.Decimal(0)
                let costIsProvisional = false
                const lots: HoldDonorOption['lots'] = []
                for (const row of rows) {
                    const cost = await this.reservations.lotUnitCost(tx, row.inventoryLotId as string, row.ownerPartyId)
                    heldQty = heldQty.plus(row.activeActualQty)
                    heldValue = heldValue.plus(cost.unitCost.mul(row.activeActualQty))
                    if (cost.isProvisional) costIsProvisional = true
                    lots.push({
                        inventoryLotId: row.inventoryLotId as string,
                        lotNo: row.lot!.lotNo,
                        warehouseName: row.warehouse.name,
                        qty: row.activeActualQty.toString(),
                    })
                }
                const delivery = openDeliveries.find(
                    (item) =>
                        item.salesOrderId === order.id &&
                        item.lines.some((line) => line.salesOrderLineId === donorLineId),
                )
                options.push({
                    donorSalesOrderLineId: donorLineId,
                    donorSalesOrderId: order.id,
                    orderNo: order.orderNo,
                    orderKind: order.kind,
                    customer: order.customer,
                    heldQty: heldQty.toString(),
                    unitCost: heldQty.isZero() ? '0' : heldValue.div(heldQty).toDecimalPlaces(4).toString(),
                    costIsProvisional,
                    lots,
                    invoiced: isInvoicedLot(order),
                    orderDate: order.orderDate,
                    lastWithdrawalAt: lastWithdrawalByOrder.get(order.id) ?? null,
                    openDelivery: delivery
                        ? {
                              deliveryNo: delivery.deliveryNo,
                              plannedAt: delivery.plannedAt,
                              vehiclePlate: delivery.vehiclePlate,
                          }
                        : null,
                })
            }
            // Gợi ý đơn lô lâu chưa rút nhất trước: khách đó ít khả năng tới rút ngay. Người duyệt
            // vẫn chọn lại được.
            const lastActivity = (option: HoldDonorOption) =>
                (option.lastWithdrawalAt ?? option.orderDate).getTime()
            return options.sort((a, b) => lastActivity(a) - lastActivity(b) || a.orderNo.localeCompare(b.orderNo))
        }
    }

    /**
     * Người duyệt chọn (hoặc bỏ chọn) nguồn hàng đang giữ cho một dòng đơn chờ duyệt. Chỉ lưu
     * KẾ HOẠCH — tồn chưa đổi; việc chuyển lượng giữ xảy ra đúng lúc đơn được duyệt xong.
     */
    async setPlans(
        salesOrderLineId: string,
        plans: Array<{ donorSalesOrderLineId: string; qty: number | string }>,
        actor: SalesActor,
        note?: string | null,
    ) {
        return this.prisma.$transaction(async (tx) => {
            const { line, context } = await this.recipientContext(tx, salesOrderLineId)
            const order = line.salesOrder
            this.assertMayPickDonors(order, actor)
            if (
                (order.kind !== SalesOrderKind.SINGLE && order.kind !== SalesOrderKind.LOT) ||
                order.status !== SalesOrderStatus.PENDING_REVIEW
            ) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_PENDING_REVIEW',
                    message: `Đơn ${order.orderNo} không còn ở trạng thái chờ duyệt nên không chọn được nguồn hàng.`,
                })
            }
            if (new Set(plans.map((plan) => plan.donorSalesOrderLineId)).size !== plans.length) {
                throw new BadRequestException({
                    code: 'HOLD_REALLOCATION_DUPLICATE_DONOR',
                    message: 'Mỗi đơn chỉ chọn một lần cho cùng một dòng hàng.',
                })
            }

            let plannedTotal = new Prisma.Decimal(0)
            const prepared: Array<{
                donorSalesOrderLineId: string
                donorSalesOrderId: string
                qty: Prisma.Decimal
                donorInvoiced: boolean
            }> = []
            for (const plan of plans) {
                const qty = new Prisma.Decimal(plan.qty)
                if (!qty.greaterThan(0)) {
                    throw new BadRequestException({
                        code: 'HOLD_REALLOCATION_QTY_INVALID',
                        message: 'Lượng lấy phải lớn hơn 0.',
                    })
                }
                const holdLines = await this.eligibleHoldLines(tx, context, plan.donorSalesOrderLineId)
                const heldQty = holdLines.reduce((sum, row) => sum.plus(row.activeActualQty), new Prisma.Decimal(0))
                if (!holdLines.length || qty.greaterThan(heldQty)) {
                    throw new BadRequestException({
                        code: 'HOLD_REALLOCATION_DONOR_INSUFFICIENT',
                        message: holdLines.length
                            ? `Đơn ${holdLines[0].salesOrderLine!.salesOrder.orderNo} chỉ còn giữ ${heldQty.toString()}, không đủ ${qty.toString()}.`
                            : 'Đơn lô được chọn không còn hàng khách chưa rút tại kho này.',
                    })
                }
                plannedTotal = plannedTotal.plus(qty)
                prepared.push({
                    donorSalesOrderLineId: plan.donorSalesOrderLineId,
                    donorSalesOrderId: holdLines[0].salesOrderLine!.salesOrder.id,
                    qty,
                    donorInvoiced: isInvoicedLot(holdLines[0].salesOrderLine!.salesOrder),
                })
            }
            if (plannedTotal.greaterThan(line.orderedActualQty)) {
                throw new BadRequestException({
                    code: 'HOLD_REALLOCATION_EXCEEDS_ORDERED',
                    message: `Tổng lượng lấy ${plannedTotal.toString()} vượt lượng đặt ${line.orderedActualQty.toString()} của dòng đơn.`,
                })
            }

            // Thay toàn bộ kế hoạch cũ của dòng đơn này.
            await tx.salesHoldReallocation.updateMany({
                where: { recipientSalesOrderLineId: salesOrderLineId, status: SalesHoldReallocationStatus.PLANNED },
                data: { status: SalesHoldReallocationStatus.CANCELLED, closedAt: new Date() },
            })
            const now = new Date()
            for (const plan of prepared) {
                await tx.salesHoldReallocation.create({
                    data: {
                        reallocationNo: await this.nextReallocationNo(tx, now),
                        status: SalesHoldReallocationStatus.PLANNED,
                        donorSalesOrderId: plan.donorSalesOrderId,
                        donorSalesOrderLineId: plan.donorSalesOrderLineId,
                        recipientSalesOrderId: order.id,
                        recipientSalesOrderLineId: salesOrderLineId,
                        plannedQty: plan.qty,
                        donorInvoiced: plan.donorInvoiced,
                        note: note?.trim() || null,
                        createdById: actor.userId,
                    },
                })
            }
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: order.id,
                eventType: 'SELECT_HOLD_SOURCE',
                actorId: actor.userId,
                metadata: {
                    salesOrderLineId,
                    plans: prepared.map((plan) => ({
                        donorSalesOrderLineId: plan.donorSalesOrderLineId,
                        qty: plan.qty.toString(),
                    })),
                } as unknown as Prisma.InputJsonObject,
            })
            return this.plansForLines(tx, [salesOrderLineId]).then((map) => map.get(salesOrderLineId) ?? [])
        })
    }

    /** Kế hoạch lấy hàng đang chờ của các dòng đơn (cho hàng đợi duyệt). */
    async plansForLines(tx: Prisma.TransactionClient | PrismaService, salesOrderLineIds: string[]) {
        const result = new Map<
            string,
            Array<{
                id: string
                reallocationNo: string
                donorSalesOrderLineId: string
                donorOrderNo: string
                donorCustomerName: string
                plannedQty: string
            }>
        >()
        if (!salesOrderLineIds.length) return result
        const rows = await tx.salesHoldReallocation.findMany({
            where: {
                recipientSalesOrderLineId: { in: salesOrderLineIds },
                status: SalesHoldReallocationStatus.PLANNED,
            },
            orderBy: { createdAt: 'asc' },
            include: { donorOrder: { select: { orderNo: true, customer: { select: { name: true } } } } },
        })
        for (const row of rows) {
            result.set(row.recipientSalesOrderLineId, [
                ...(result.get(row.recipientSalesOrderLineId) ?? []),
                {
                    id: row.id,
                    reallocationNo: row.reallocationNo,
                    donorSalesOrderLineId: row.donorSalesOrderLineId,
                    donorOrderNo: row.donorOrder.orderNo,
                    donorCustomerName: row.donorOrder.customer.name,
                    plannedQty: row.plannedQty.toString(),
                },
            ])
        }
        return result
    }

    /**
     * Thực hiện các kế hoạch lấy hàng của một đơn vừa được duyệt, TRƯỚC khi đơn giữ hàng: nhả
     * lượng giữ của đơn bị lấy và giữ ngay đúng các lô đó cho đơn nhận, trong cùng giao dịch
     * duyệt. Trả về các đơn vừa bị lấy hàng để lượt ưu tiên bù ngay sau đó không bù ngược lại.
     */
    async executePlans(tx: Prisma.TransactionClient, recipientOrderId: string, actor: SalesActor) {
        const plans = await tx.salesHoldReallocation.findMany({
            where: { recipientSalesOrderId: recipientOrderId, status: SalesHoldReallocationStatus.PLANNED },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            include: {
                donorOrder: {
                    select: {
                        id: true,
                        orderNo: true,
                        createdById: true,
                        submittedById: true,
                        customer: { select: { name: true } },
                    },
                },
                recipientOrder: { select: { id: true, orderNo: true, orderDate: true, legalEntityId: true, customerPartyId: true } },
            },
        })
        if (!plans.length) return { donorOrderIds: [] as string[] }

        // Khóa các đơn bị lấy theo thứ tự cố định để hai người duyệt cùng lúc không lấy trùng.
        const donorOrderIds = [...new Set(plans.map((plan) => plan.donorSalesOrderId))].sort()
        for (const donorOrderId of donorOrderIds) {
            await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${donorOrderId}::uuid FOR UPDATE`
        }

        const recipientOrder = plans[0].recipientOrder
        const now = new Date()
        let reservationId: string | null = null
        let reservationLineNo = 0
        for (const plan of plans) {
            const { context } = await this.recipientContext(tx, plan.recipientSalesOrderLineId)
            const holdLines = await this.eligibleHoldLines(tx, context, plan.donorSalesOrderLineId)
            const heldQty = holdLines.reduce((sum, row) => sum.plus(row.activeActualQty), new Prisma.Decimal(0))
            const plannedQty = new Prisma.Decimal(plan.plannedQty)
            if (plannedQty.greaterThan(heldQty)) {
                throw new BadRequestException({
                    code: 'HOLD_REALLOCATION_DONOR_INSUFFICIENT',
                    message: `Không thể duyệt: đơn ${plan.donorOrder.orderNo} chỉ còn giữ ${heldQty.toString()} có thể phân bổ lại, không đủ ${plannedQty.toString()} đã chọn. Hãy chọn lại nguồn hàng.`,
                    detail: { reallocationNo: plan.reallocationNo, heldQty: heldQty.toString() },
                })
            }
            if (!reservationId) {
                const reservation = await tx.inventoryReservation.create({
                    data: {
                        reservationNo: await this.reservations.nextReservationNo(tx, recipientOrder.orderDate),
                        legalEntityId: recipientOrder.legalEntityId,
                        customerPartyId: recipientOrder.customerPartyId,
                        salesOrderId: recipientOrder.id,
                        expiresAt: null,
                        note: `Giữ hàng phân bổ lại cho đơn bán ${recipientOrder.orderNo}`,
                    },
                    select: { id: true },
                })
                reservationId = reservation.id
            }

            let remaining = plannedQty
            let lineNo = 0
            for (const holdLine of holdLines) {
                if (!remaining.greaterThan(0)) break
                const active = new Prisma.Decimal(holdLine.activeActualQty)
                const takeQty = Prisma.Decimal.min(remaining, active)
                const takeV15 =
                    holdLine.activeV15Qty == null
                        ? null
                        : takeQty.equals(active)
                          ? holdLine.activeV15Qty
                          : new Prisma.Decimal(holdLine.activeV15Qty).mul(takeQty).div(active).toDecimalPlaces(6)
                // Chụp giá vốn lô TRƯỚC khi chuyển: đây là mốc so sánh khi lô bù vào sau này.
                const cost = await this.reservations.lotUnitCost(
                    tx,
                    holdLine.inventoryLotId as string,
                    holdLine.ownerPartyId,
                )
                await this.inventory.releaseReservationLine(tx, {
                    reservationLineId: holdLine.id,
                    actualQty: takeQty,
                    v15Qty: takeV15,
                    idempotencyKey: `hold-reallocation:${plan.id}:release:${holdLine.id}`,
                    occurredAt: now,
                    actorId: actor.userId,
                    reason: `Phân bổ lại sang đơn ${recipientOrder.orderNo} theo ${plan.reallocationNo}`,
                    // Đơn bị lấy vẫn còn hiệu lực và sẽ được giữ lại khi có hàng bù.
                    keepReservationOpen: true,
                })
                const requestedV15Qty = takeV15 != null && new Prisma.Decimal(takeV15).greaterThan(0) ? takeV15 : null
                const recipientLine = await tx.inventoryReservationLine.create({
                    data: {
                        reservationId,
                        lineNo: ++reservationLineNo,
                        warehouseId: holdLine.warehouseId,
                        productId: holdLine.productId,
                        ownerPartyId: holdLine.ownerPartyId,
                        salesOrderLineId: plan.recipientSalesOrderLineId,
                        inventoryLotId: holdLine.inventoryLotId,
                        requestedActualQty: takeQty,
                        requestedV15Qty,
                    },
                })
                await this.inventory.activateReservationLine(tx, {
                    reservationLineId: recipientLine.id,
                    actualQty: takeQty,
                    v15Qty: requestedV15Qty,
                    idempotencyKey: `hold-reallocation:${plan.id}:activate:${recipientLine.id}`,
                    occurredAt: now,
                    actorId: actor.userId,
                    reason: `Lấy từ đơn ${plan.donorOrder.orderNo} theo ${plan.reallocationNo}`,
                })
                await tx.salesHoldReallocationLine.create({
                    data: {
                        reallocationId: plan.id,
                        lineNo: ++lineNo,
                        warehouseId: holdLine.warehouseId,
                        ownerPartyId: holdLine.ownerPartyId,
                        inventoryLotId: holdLine.inventoryLotId as string,
                        actualQty: takeQty,
                        v15Qty: requestedV15Qty,
                        unitCost: cost.unitCost,
                        costIsProvisional: cost.isProvisional,
                    },
                })
                remaining = remaining.minus(takeQty)
            }

            await tx.salesHoldReallocation.update({
                where: { id: plan.id },
                data: {
                    status: SalesHoldReallocationStatus.PENDING_BACKFILL,
                    takenQty: plannedQty,
                    executedById: actor.userId,
                    executedAt: now,
                    version: { increment: 1 },
                },
            })
            const metadata = {
                reallocationNo: plan.reallocationNo,
                qty: plannedQty.toString(),
                donorSalesOrderId: plan.donorSalesOrderId,
                donorOrderNo: plan.donorOrder.orderNo,
                recipientSalesOrderId: recipientOrder.id,
                recipientOrderNo: recipientOrder.orderNo,
            } as unknown as Prisma.InputJsonObject
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: plan.donorSalesOrderId,
                eventType: 'HOLD_REALLOCATED_OUT',
                actorId: actor.userId,
                reason: `Phân bổ lại ${plannedQty.toString()} sang đơn ${recipientOrder.orderNo}`,
                metadata,
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: recipientOrder.id,
                eventType: 'HOLD_REALLOCATED_IN',
                actorId: actor.userId,
                reason: `Lấy ${plannedQty.toString()} từ hàng đang giữ của đơn ${plan.donorOrder.orderNo}`,
                metadata,
            })
            // Sale của đơn bị lấy phải biết ngay: khách của họ đang chờ hàng bù.
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ORDER_HOLD_REALLOCATED,
                    aggregateType: 'SALES_ORDER',
                    aggregateId: plan.donorSalesOrderId,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_HOLD_REALLOCATED}:${plan.id}`,
                    payload: {
                        entityType: 'SALES_ORDER',
                        entityId: plan.donorSalesOrderId,
                        orderNo: plan.donorOrder.orderNo,
                        customerName: plan.donorOrder.customer.name,
                        qty: plannedQty.toString(),
                        recipientOrderNo: recipientOrder.orderNo,
                        reallocationNo: plan.reallocationNo,
                        recipientUserIds: [plan.donorOrder.createdById, plan.donorOrder.submittedById].filter(
                            (value): value is string => !!value,
                        ),
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
        }

        // Đơn lẻ chưa có lệnh xuất tụt về "giữ một phần"; đơn đã có lệnh xuất thì giữ nguyên.
        for (const donorOrderId of donorOrderIds) {
            await this.orderStatus.recompute(tx, donorOrderId)
        }
        return { donorOrderIds }
    }

    /** Giữ lại hàng cho một đơn đang chờ bù; đơn lẻ đủ hàng mà chưa có lệnh xuất thì tạo lệnh. */
    async backfillDonor(tx: Prisma.TransactionClient, donorOrderId: string, actor: SalesActor) {
        const order = await tx.salesOrder.findUnique({
            where: { id: donorOrderId },
            select: {
                kind: true,
                status: true,
                orderNo: true,
                createdById: true,
                submittedById: true,
                customer: { select: { name: true } },
            },
        })
        if (!order || !DONOR_ORDER_STATUSES.includes(order.status)) return null
        const beforeIds = new Set(
            (
                await tx.salesHoldReallocationBackfill.findMany({
                    where: { reallocation: { donorSalesOrderId: donorOrderId } },
                    select: { id: true },
                })
            ).map((row) => row.id),
        )
        const outcome = await this.reservations.reserveOrder(tx, donorOrderId, actor)
        const fresh = (
            await tx.salesHoldReallocationBackfill.findMany({
                where: { reallocation: { donorSalesOrderId: donorOrderId } },
                select: {
                    id: true,
                    actualQty: true,
                    lot: { select: { lotNo: true } },
                    reallocation: { select: { reallocationNo: true } },
                },
            })
        ).filter((row) => !beforeIds.has(row.id))
        if (fresh.length) {
            const qty = fresh.reduce((sum, row) => sum.plus(row.actualQty), new Prisma.Decimal(0))
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ORDER_HOLD_BACKFILLED,
                    aggregateType: 'SALES_ORDER',
                    aggregateId: donorOrderId,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_HOLD_BACKFILLED}:${fresh.map((row) => row.id).sort().join(',')}`,
                    payload: {
                        entityType: 'SALES_ORDER',
                        entityId: donorOrderId,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        qty: qty.toString(),
                        backfillSummary: fresh
                            .map((row) => `${row.reallocation.reallocationNo}: lô ${row.lot.lotNo} ${row.actualQty.toString()}`)
                            .join('; '),
                        recipientUserIds: [order.createdById, order.submittedById].filter(
                            (value): value is string => !!value,
                        ),
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
        }
        if (order.kind !== SalesOrderKind.LOT) {
            if (outcome.fullyReserved) {
                await this.deliveries.createForOrder(tx, donorOrderId, { userId: actor.userId, permissions: actor.permissions })
            }
            await this.orderStatus.recompute(tx, donorOrderId)
        }
        return {
            ...outcome,
            orderNo: order.orderNo,
            backfilledQty: fresh.reduce((sum, row) => sum.plus(row.actualQty), new Prisma.Decimal(0)).toString(),
        }
    }

    /**
     * Bù cho mọi đơn đang chờ bù (lọc theo mặt hàng nếu có), đơn bị lấy trước được bù trước.
     * Gọi ngay khi có hàng tự do mới (nhập kho, hóa đơn NCC mở hàng chờ) và trước khi một đơn
     * mới giữ hàng, để lượng chờ bù luôn được ưu tiên trước đơn mới.
     */
    async backfillOpen(
        tx: Prisma.TransactionClient,
        args: { productIds?: string[]; excludeDonorOrderIds?: string[]; actor: SalesActor },
    ) {
        const open = await tx.salesHoldReallocation.findMany({
            where: {
                status: { in: OPEN_HOLD_REALLOCATION_STATUSES },
                ...(args.productIds?.length ? { donorLine: { productId: { in: args.productIds } } } : {}),
                ...(args.excludeDonorOrderIds?.length
                    ? { donorSalesOrderId: { notIn: args.excludeDonorOrderIds } }
                    : {}),
            },
            orderBy: [{ executedAt: 'asc' }, { createdAt: 'asc' }],
            select: { donorSalesOrderId: true },
        })
        const donorOrderIds = [...new Set(open.map((row) => row.donorSalesOrderId))]
        const backfilled: Array<{ salesOrderId: string; orderNo: string; qty: string }> = []
        for (const donorOrderId of donorOrderIds) {
            const result = await this.backfillDonor(tx, donorOrderId, args.actor)
            if (result && new Prisma.Decimal(result.backfilledQty).greaterThan(0)) {
                backfilled.push({ salesOrderId: donorOrderId, orderNo: result.orderNo, qty: result.backfilledQty })
            }
        }
        return backfilled
    }

    /**
     * Đơn nhận vừa nhả hết lượng giữ (hủy hoặc trả về chờ duyệt trước khi kho xuất): hàng lấy
     * của đơn khác quay về đúng đơn đó ngay trong cùng giao dịch.
     */
    async afterRecipientReleased(tx: Prisma.TransactionClient, recipientOrderId: string, actor: SalesActor) {
        const open = await tx.salesHoldReallocation.findMany({
            where: { recipientSalesOrderId: recipientOrderId, status: { in: OPEN_HOLD_REALLOCATION_STATUSES } },
            orderBy: [{ executedAt: 'asc' }, { createdAt: 'asc' }],
            select: { donorSalesOrderId: true },
        })
        for (const donorOrderId of [...new Set(open.map((row) => row.donorSalesOrderId))]) {
            await this.backfillDonor(tx, donorOrderId, actor)
        }
    }

    /** Bù tay: thử giữ lại ngay bằng tồn tự do hiện có (FIFO) cho đơn bị lấy của một phiếu. */
    async backfillNow(id: string, actor: SalesActor) {
        await this.prisma.$transaction(async (tx) => {
            const row = await tx.salesHoldReallocation.findUnique({
                where: { id },
                select: { donorSalesOrderId: true, status: true, reallocationNo: true },
            })
            if (!row) throw new NotFoundException('SALES_HOLD_REALLOCATION_NOT_FOUND')
            if (!OPEN_HOLD_REALLOCATION_STATUSES.includes(row.status)) {
                throw new BadRequestException({
                    code: 'HOLD_REALLOCATION_NOT_AWAITING_BACKFILL',
                    message: `Phiếu ${row.reallocationNo} không còn chờ bù.`,
                })
            }
            await this.backfillDonor(tx, row.donorSalesOrderId, actor)
        })
        return this.detail(id)
    }

    /**
     * Số liệu của một phiếu để hiển thị: lượng chờ bù, giá vốn lô đã lấy, giá vốn lô bù và
     * hai con số lãi/lỗ (lãi của lượng bù theo giá bán cho đơn bị lấy; chênh lệch giá vốn so
     * với lô ban đầu). Giá vốn tạm tính thì kết quả cũng là tạm tính.
     */
    private present(row: ReallocationRow) {
        const zero = new Prisma.Decimal(0)
        const takenQty = new Prisma.Decimal(row.takenQty)
        const takenValue = row.lines.reduce((sum, line) => sum.plus(line.unitCost.mul(line.actualQty)), zero)
        const takenUnitCost = takenQty.greaterThan(0) ? takenValue.div(takenQty) : zero
        const backfilledQty = row.backfills.reduce((sum, item) => sum.plus(item.actualQty), zero)
        const backfillValue = row.backfills.reduce((sum, item) => sum.plus(item.unitCost.mul(item.actualQty)), zero)
        const outstandingQty = Prisma.Decimal.max(
            takenQty.minus(row.backfilledQty).minus(row.waivedQty),
            0,
        )
        // Giá bán thuần mỗi đơn vị, cùng cách tính với báo cáo lợi nhuận.
        const donorNetUnitPrice = salesLineNetUnitPrice(row.donorLine)
        const recipientNetUnitPrice = salesLineNetUnitPrice(row.recipientLine)
        const isProvisional =
            row.lines.some((line) => line.costIsProvisional) || row.backfills.some((item) => item.costIsProvisional)
        return {
            id: row.id,
            reallocationNo: row.reallocationNo,
            status: row.status,
            donorInvoiced: row.donorInvoiced,
            note: row.note,
            createdAt: row.createdAt,
            executedAt: row.executedAt,
            closedAt: row.closedAt,
            donorOrder: row.donorOrder,
            recipientOrder: row.recipientOrder,
            donorSalesOrderLineId: row.donorSalesOrderLineId,
            recipientSalesOrderLineId: row.recipientSalesOrderLineId,
            product: row.donorLine.product,
            warehouse: row.donorLine.issueWarehouse
                ? { id: row.donorLine.issueWarehouse.id, code: row.donorLine.issueWarehouse.code, name: row.donorLine.issueWarehouse.name }
                : null,
            plannedQty: row.plannedQty.toString(),
            takenQty: takenQty.toString(),
            backfilledQty: row.backfilledQty.toString(),
            waivedQty: row.waivedQty.toString(),
            outstandingQty: outstandingQty.toString(),
            takenUnitCost: takenUnitCost.toDecimalPlaces(4).toString(),
            donorNetUnitPrice: donorNetUnitPrice.toString(),
            recipientNetUnitPrice: recipientNetUnitPrice.toString(),
            lines: row.lines.map((line) => ({
                inventoryLotId: line.inventoryLotId,
                lotNo: line.lot.lotNo,
                actualQty: line.actualQty.toString(),
                unitCost: line.unitCost.toString(),
                costIsProvisional: line.costIsProvisional,
            })),
            backfills: row.backfills.map((item) => ({
                inventoryLotId: item.inventoryLotId,
                lotNo: item.lot.lotNo,
                actualQty: item.actualQty.toString(),
                unitCost: item.unitCost.toString(),
                freightUnitCost: item.freightUnitCost.toString(),
                lossUnitCost: item.lossUnitCost.toString(),
                fromTransfer: Boolean(item.sourceMovementId),
                costIsProvisional: item.costIsProvisional,
                createdAt: item.createdAt,
            })),
            result: {
                /** Lãi thực của lần bán vượt = (giá bán cho đơn nhận − giá vốn bù) × lượng đã bù. */
                realProfit: recipientNetUnitPrice.mul(backfilledQty).minus(backfillValue).toDecimalPlaces(0).toString(),
                /** Lãi/lỗ của lượng đã bù = (giá bán cho đơn bị lấy − giá vốn lô bù) × lượng bù. */
                backfillProfit: donorNetUnitPrice.mul(backfilledQty).minus(backfillValue).toDecimalPlaces(0).toString(),
                /** Chênh lệch giá vốn = (giá vốn lô đã lấy − giá vốn lô bù) × lượng bù. Âm là bù đắt hơn. */
                costVariance: takenUnitCost.mul(backfilledQty).minus(backfillValue).toDecimalPlaces(0).toString(),
                isProvisional,
            },
        }
    }

    async detail(id: string) {
        const row = await this.prisma.salesHoldReallocation.findUnique({ where: { id }, include: REALLOCATION_INCLUDE })
        if (!row) throw new NotFoundException('SALES_HOLD_REALLOCATION_NOT_FOUND')
        return this.withEstimate(this.present(row), row)
    }

    /**
     * Phần CHƯA bù: ước tính nếu bù ngay hôm nay bằng tồn tự do hiện có tại kho của đơn bị lấy.
     * Không đủ tồn để ước tính thì để trống — con số đoán mò tệ hơn là không có số.
     */
    private async withEstimate(
        presented: ReturnType<SalesHoldReallocationService['present']>,
        row: ReallocationRow,
    ) {
        const outstandingQty = new Prisma.Decimal(presented.outstandingQty)
        const warehouse = row.donorLine.issueWarehouse
        let pendingEstimate: { replacementUnitCost: string; profit: string; costVariance: string } | null = null
        if (outstandingQty.greaterThan(0) && warehouse) {
            const stock = await this.prisma.stockBalance.findMany({
                where: {
                    warehouseId: warehouse.id,
                    productId: row.donorLine.product.id,
                    ownerPartyId: warehouse.legalEntity.partyId,
                    actualQty: { gt: 0 },
                },
                select: { warehouseId: true, ownerPartyId: true, inventoryLotId: true, actualQty: true, lot: { select: { receivedAt: true } } },
                orderBy: [{ lot: { receivedAt: 'asc' } }, { id: 'asc' }],
            })
            const restrictions = await this.inventory.lotRestrictions(
                this.prisma,
                stock.map((item) => item.inventoryLotId),
            )
            let remaining = outstandingQty
            let value = new Prisma.Decimal(0)
            for (const item of stock) {
                if (!remaining.greaterThan(0)) break
                const freeQty = Prisma.Decimal.min(remaining, item.actualQty.minus(restrictions(item).unsellable))
                if (!freeQty.greaterThan(0)) continue
                const cost = await this.reservations.lotUnitCost(this.prisma, item.inventoryLotId, item.ownerPartyId)
                value = value.plus(cost.unitCost.mul(freeQty))
                remaining = remaining.minus(freeQty)
            }
            if (!remaining.greaterThan(0)) {
                const replacementUnitCost = value.div(outstandingQty)
                pendingEstimate = {
                    replacementUnitCost: replacementUnitCost.toDecimalPlaces(4).toString(),
                    profit: new Prisma.Decimal(presented.donorNetUnitPrice)
                        .minus(replacementUnitCost)
                        .mul(outstandingQty)
                        .toDecimalPlaces(0)
                        .toString(),
                    costVariance: new Prisma.Decimal(presented.takenUnitCost)
                        .minus(replacementUnitCost)
                        .mul(outstandingQty)
                        .toDecimalPlaces(0)
                        .toString(),
                }
            }
        }
        return { ...presented, pendingEstimate }
    }

    /**
     * Tổng hợp bán vượt theo kho × mặt hàng cho các phiếu thực hiện trong một tháng (YYYY-MM,
     * giờ Việt Nam): số phiếu, lượng bán vượt, đã bù, còn chờ bù, lãi thực và chênh giá vốn của
     * phần đã bù.
     */
    async summary(month: string) {
        const [year, monthNo] = month.split('-').map(Number)
        if (!year || !monthNo || monthNo < 1 || monthNo > 12) {
            throw new BadRequestException({ code: 'MONTH_INVALID', message: 'Tháng phải có dạng YYYY-MM.' })
        }
        const from = new Date(`${month}-01T00:00:00+07:00`)
        const nextMonth = monthNo === 12 ? `${year + 1}-01` : `${year}-${String(monthNo + 1).padStart(2, '0')}`
        const to = new Date(`${nextMonth}-01T00:00:00+07:00`)
        const rows = await this.prisma.salesHoldReallocation.findMany({
            where: {
                status: { notIn: [SalesHoldReallocationStatus.PLANNED, SalesHoldReallocationStatus.CANCELLED] },
                executedAt: { gte: from, lt: to },
            },
            include: REALLOCATION_INCLUDE,
        })
        const groups = new Map<
            string,
            {
                warehouse: { id: string; code: string; name: string } | null
                product: { id: string; code: string; name: string; uom: string }
                count: number
                takenQty: Prisma.Decimal
                backfilledQty: Prisma.Decimal
                outstandingQty: Prisma.Decimal
                realProfit: Prisma.Decimal
                costVariance: Prisma.Decimal
                isProvisional: boolean
            }
        >()
        for (const row of rows) {
            const presented = this.present(row)
            const key = `${presented.warehouse?.id ?? '-'}:${presented.product.id}`
            const group = groups.get(key) ?? {
                warehouse: presented.warehouse,
                product: presented.product,
                count: 0,
                takenQty: new Prisma.Decimal(0),
                backfilledQty: new Prisma.Decimal(0),
                outstandingQty: new Prisma.Decimal(0),
                realProfit: new Prisma.Decimal(0),
                costVariance: new Prisma.Decimal(0),
                isProvisional: false,
            }
            group.count += 1
            group.takenQty = group.takenQty.plus(presented.takenQty)
            group.backfilledQty = group.backfilledQty.plus(presented.backfilledQty)
            group.outstandingQty = group.outstandingQty.plus(presented.outstandingQty)
            group.realProfit = group.realProfit.plus(presented.result.realProfit)
            group.costVariance = group.costVariance.plus(presented.result.costVariance)
            group.isProvisional = group.isProvisional || presented.result.isProvisional
            groups.set(key, group)
        }
        return {
            month,
            items: [...groups.values()].map((group) => ({
                ...group,
                takenQty: group.takenQty.toString(),
                backfilledQty: group.backfilledQty.toString(),
                outstandingQty: group.outstandingQty.toString(),
                realProfit: group.realProfit.toString(),
                costVariance: group.costVariance.toString(),
            })),
        }
    }

    /** Danh sách phiếu phân bổ lại (mặc định: đang chờ bù) — màn "Danh sách chờ bù". */
    async list(query: { status?: string; salesOrderId?: string }) {
        const status =
            query.status === 'ALL'
                ? { not: SalesHoldReallocationStatus.PLANNED }
                : query.status && query.status in SalesHoldReallocationStatus
                  ? (query.status as SalesHoldReallocationStatus)
                  : { in: OPEN_HOLD_REALLOCATION_STATUSES }
        const rows = await this.prisma.salesHoldReallocation.findMany({
            where: {
                // Phiếu của một đơn thì hiện đủ mọi trạng thái đã thực hiện, không chỉ chờ bù.
                status: query.salesOrderId
                    ? { notIn: [SalesHoldReallocationStatus.PLANNED, SalesHoldReallocationStatus.CANCELLED] }
                    : status,
                ...(query.salesOrderId
                    ? {
                          OR: [
                              { donorSalesOrderId: query.salesOrderId },
                              { recipientSalesOrderId: query.salesOrderId },
                          ],
                      }
                    : {}),
            },
            orderBy: [{ executedAt: 'asc' }, { createdAt: 'asc' }],
            take: 200,
            include: REALLOCATION_INCLUDE,
        })
        const items: Array<Awaited<ReturnType<SalesHoldReallocationService['withEstimate']>>> = []
        for (const row of rows) items.push(await this.withEstimate(this.present(row), row))
        return { items }
    }
}
