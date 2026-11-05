import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import {
    Prisma,
    SalesApprovalStatus,
    SalesInvoiceStatus,
    SalesOrderKind,
    SalesOrderStatus,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { SalesActor } from './sales-order-workflow.service'
import { SalesReservationService } from './sales-reservation.service'
import { SalesOrderStatusService } from './sales-order-status.service'
import { SalesLotService } from './sales-lot.service'
import { assertNotMaker } from './sales-maker-checker'
import { SalesDeliveriesService } from './sales-deliveries.service'
import { InvoiceCorrectionRequest, SalesInvoicesService } from './sales-invoices.service'
import { isValidAdjustReplaceReason } from 'src/infra/misa/adjust-replace-reasons'
import { SalesReturnsService } from './sales-returns.service'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { SALES_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import {
    CreateInvoiceCorrectionDto,
    CreateSalesOrderAdjustmentDto,
    DecideSalesOrderAdjustmentDto,
} from './dto/sales-order-adjustment.dto'

const adjustmentInclude = Prisma.validator<Prisma.SalesOrderAdjustmentInclude>()({
    salesOrder: {
        select: {
            id: true,
            orderNo: true,
            kind: true,
            status: true,
            customer: { select: { id: true, code: true, name: true } },
        },
    },
    deliveries: {
        orderBy: { createdAt: 'asc' },
        select: { id: true, deliveryNo: true, status: true, warehouse: { select: { name: true } } },
    },
    returns: {
        orderBy: { createdAt: 'asc' },
        select: {
            id: true,
            returnNo: true,
            status: true,
            warehouse: { select: { name: true } },
            lines: { select: { requestedActualQty: true, actualQty: true } },
        },
    },
    invoices: {
        orderBy: { createdAt: 'asc' },
        select: {
            id: true,
            invoiceNoInternal: true,
            misaInvoiceNo: true,
            status: true,
            adjustmentDirection: true,
            grandTotal: true,
        },
    },
    lines: {
        orderBy: { orderLine: { lineNo: 'asc' } },
        include: {
            orderLine: {
                select: {
                    id: true,
                    lineNo: true,
                    product: { select: { id: true, code: true, name: true, uom: true } },
                },
            },
        },
    },
})

/** Đơn ở các trạng thái này không còn hiệu lực để tạo/duyệt đơn điều chỉnh. */
const INACTIVE_ORDER_STATUSES: SalesOrderStatus[] = [
    SalesOrderStatus.DRAFT,
    SalesOrderStatus.PENDING_REVIEW,
    SalesOrderStatus.REJECTED,
    SalesOrderStatus.CANCELLED,
]

/** Đơn ở các trạng thái này đã giữ đủ hàng và kho đã (hoặc đang) có lệnh xuất. */
const FULLY_HELD_STATUSES: SalesOrderStatus[] = [
    SalesOrderStatus.RESERVED,
    SalesOrderStatus.WAREHOUSE_PROCESSING,
    SalesOrderStatus.PARTIALLY_DELIVERED,
]

@Injectable()
export class SalesOrderAdjustmentsService {
    private readonly logger = new Logger(SalesOrderAdjustmentsService.name)

    constructor(
        private readonly prisma: PrismaService,
        private readonly reservations: SalesReservationService,
        private readonly orderStatus: SalesOrderStatusService,
        private readonly lots: SalesLotService,
        private readonly deliveries: SalesDeliveriesService,
        private readonly invoices: SalesInvoicesService,
        private readonly returns: SalesReturnsService,
        private readonly events: SalesWorkflowEventsService,
        private readonly notificationOutbox: NotificationOutboxService,
    ) {}

    private async nextNo(tx: Prisma.TransactionClient, date: Date) {
        const period = `${String(date.getUTCFullYear()).slice(-2)}${String(date.getUTCMonth() + 1).padStart(2, '0')}`
        const sequence = await tx.documentSequence.upsert({
            where: { moduleCode_period: { moduleCode: 'SALES_ORDER_ADJUSTMENT', period } },
            create: { moduleCode: 'SALES_ORDER_ADJUSTMENT', period, currentNo: 1 },
            update: { currentNo: { increment: 1 } },
        })
        return `DCBH${period}${String(sequence.currentNo).padStart(4, '0')}`
    }

    list(salesOrderId?: string) {
        return this.prisma.salesOrderAdjustment.findMany({
            where: { salesOrderId: salesOrderId || undefined },
            include: adjustmentInclude,
            orderBy: { createdAt: 'desc' },
        })
    }

    async detail(id: string) {
        const adjustment = await this.prisma.salesOrderAdjustment.findUnique({
            where: { id },
            include: adjustmentInclude,
        })
        if (!adjustment) throw new NotFoundException('SALES_ORDER_ADJUSTMENT_NOT_FOUND')
        return adjustment
    }

    /**
     * "Xử lý hóa đơn" trên màn hóa đơn (như meInvoice).
     *
     * - Đổi tiền / lượng: lập phiếu điều chỉnh đơn (DCBH) chờ quản lý duyệt. Duyệt xong hệ
     *   thống mới sửa đơn, kho và dựng hóa đơn nháp đúng loại kế toán đã chọn — kế toán không
     *   phát hành được thứ chưa ai duyệt.
     * - Hóa đơn thay thế chỉ sửa thông tin: lập nháp ngay, không cần duyệt.
     */
    async createFromInvoice(dto: CreateInvoiceCorrectionDto, actor: SalesActor) {
        const reason = dto.reason?.trim()
        if (!reason) {
            throw new BadRequestException({
                code: 'SALES_CORRECTION_REASON_REQUIRED',
                message: 'Nhập lý do lập hóa đơn điều chỉnh / thay thế.',
            })
        }
        if (dto.reasonCode != null && !isValidAdjustReplaceReason(dto.reasonCode, dto.mode)) {
            throw new BadRequestException({
                code: 'SALES_CORRECTION_REASON_CODE_INVALID',
                message: 'Lý do theo quy định CQT không hợp với loại hóa đơn đã chọn.',
            })
        }
        const { source, invoicedQty } = await this.invoices.correctionSource(this.prisma, dto.invoiceId, dto.mode)
        const orderId = source.salesOrderId
        const orderLines = await this.prisma.salesOrderLine.findMany({
            where: { id: { in: [...invoicedQty.keys()] } },
            select: { id: true, lineNo: true, orderedActualQty: true, unitPrice: true },
        })
        const changes: Array<{ salesOrderLineId: string; adjustedQty?: number; adjustedUnitPrice?: number }> = []
        for (const line of dto.lines ?? []) {
            const orderLine = orderLines.find((row) => row.id === line.salesOrderLineId)
            if (!orderLine) throw new BadRequestException('SALES_CORRECTION_LINE_NOT_IN_INVOICE')
            const invoiced = invoicedQty.get(orderLine.id)!
            const qtyDelta = new Prisma.Decimal(line.qty).minus(invoiced)
            const priceChanged = !new Prisma.Decimal(line.unitPrice).equals(orderLine.unitPrice)
            if (qtyDelta.isZero() && !priceChanged) continue
            const adjustedQty = new Prisma.Decimal(orderLine.orderedActualQty).plus(qtyDelta)
            if (!adjustedQty.greaterThan(0)) {
                throw new BadRequestException({
                    code: 'SALES_CORRECTION_QTY_INVALID',
                    message: `Dòng ${orderLine.lineNo}: số lượng sau điều chỉnh phải lớn hơn 0. Bỏ hẳn hàng thì hủy hóa đơn / đơn.`,
                })
            }
            changes.push({
                salesOrderLineId: orderLine.id,
                ...(qtyDelta.isZero() ? {} : { adjustedQty: adjustedQty.toNumber() }),
                ...(priceChanged ? { adjustedUnitPrice: line.unitPrice } : {}),
            })
        }
        const buyer = {
            name: dto.buyerName,
            taxCode: dto.buyerTaxCode,
            address: dto.buyerAddress,
            email: dto.buyerEmail,
        }

        if (!changes.length) {
            if (dto.mode === 'ADJUSTMENT') {
                throw new BadRequestException({
                    code: 'SALES_CORRECTION_UNCHANGED',
                    message: 'Chưa đổi số lượng hay đơn giá nào. Chỉ sửa thông tin người mua / tên hàng thì lập hóa đơn thay thế.',
                })
            }
            const invoice = await this.invoices.createReplacementDraft(
                source.id,
                {
                    reason,
                    reasonCode: dto.reasonCode,
                    agreementNo: dto.agreementNo,
                    agreementDate: dto.agreementDate,
                    buyer,
                    descriptions: Object.fromEntries((dto.descriptions ?? []).map((row) => [row.lineNo, row.description])),
                },
                actor,
            )
            return { kind: 'INVOICE_DRAFT' as const, invoice, adjustment: null }
        }

        if (!orderId || source.withdrawalRequestId) {
            throw new BadRequestException({
                code: 'SALES_CORRECTION_WITHDRAWAL_UNSUPPORTED',
                message: 'Hóa đơn theo phiếu rút lô chưa hỗ trợ điều chỉnh tiền / lượng tại đây — lập trên meInvoice.',
            })
        }
        const request: InvoiceCorrectionRequest = {
            mode: dto.mode,
            sourceInvoiceId: source.id,
            reason,
            reasonCode: dto.reasonCode ?? null,
            agreementNo: dto.agreementNo?.trim() || null,
            agreementDate: dto.agreementDate?.slice(0, 10) || null,
            buyer: dto.mode === 'REPLACEMENT' ? buyer : undefined,
        }
        const sourceNo = source.misaInvoiceNo ?? source.invoiceNoInternal
        const adjustment = await this.create(
            {
                salesOrderId: orderId,
                reason: `${dto.mode === 'REPLACEMENT' ? 'Thay thế' : 'Điều chỉnh'} HĐ ${sourceNo}: ${reason}`,
                lines: changes,
            },
            actor,
            { invoiceCorrection: request as unknown as Prisma.InputJsonObject },
        )
        return { kind: 'ADJUSTMENT_REQUEST' as const, invoice: null, adjustment }
    }

    async create(
        dto: CreateSalesOrderAdjustmentDto,
        actor: SalesActor,
        extra: { invoiceCorrection?: Prisma.InputJsonObject } = {},
    ) {
        const reason = dto.reason?.trim()
        if (!reason) {
            throw new BadRequestException({
                code: 'SALES_ADJUSTMENT_REASON_REQUIRED',
                message: 'Đơn điều chỉnh bắt buộc nhập lý do.',
            })
        }
        const uniqueLineIds = [...new Set(dto.lines.map((line) => line.salesOrderLineId))]
        if (uniqueLineIds.length !== dto.lines.length) {
            throw new BadRequestException('SALES_ADJUSTMENT_DUPLICATE_LINE')
        }

        const id = await this.prisma.$transaction(async (tx) => {
            // Khóa đầu đơn để hai người không cùng tạo được hai phiếu chờ duyệt.
            await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${dto.salesOrderId}::uuid FOR UPDATE`
            const order = await tx.salesOrder.findUnique({
                where: { id: dto.salesOrderId },
                include: {
                    customer: { select: { name: true } },
                    lines: { where: { id: { in: uniqueLineIds } } },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            if (!order.approvedAt || INACTIVE_ORDER_STATUSES.includes(order.status)) {
                throw new BadRequestException({
                    code: 'SALES_ADJUSTMENT_ORDER_NOT_APPROVED',
                    message: 'Chỉ tạo đơn điều chỉnh cho đơn bán đã được duyệt và còn hiệu lực.',
                })
            }
            if (order.lines.length !== uniqueLineIds.length) {
                throw new BadRequestException('SALES_ADJUSTMENT_LINE_NOT_IN_ORDER')
            }
            const pending = await tx.salesOrderAdjustment.findFirst({
                where: { salesOrderId: order.id, status: SalesApprovalStatus.PENDING },
                select: { adjustmentNo: true },
            })
            if (pending) {
                throw new ConflictException({
                    code: 'SALES_ADJUSTMENT_ALREADY_PENDING',
                    message: `Đơn đang có phiếu điều chỉnh ${pending.adjustmentNo} chờ duyệt.`,
                })
            }

            const inputByLineId = new Map(dto.lines.map((line) => [line.salesOrderLineId, line]))
            const lines = order.lines.map((orderLine) => {
                const input = inputByLineId.get(orderLine.id)!
                const previousQty = new Prisma.Decimal(orderLine.orderedActualQty)
                const adjustedQty = new Prisma.Decimal(input.adjustedQty ?? previousQty)
                const previousUnitPrice = new Prisma.Decimal(orderLine.unitPrice)
                const adjustedUnitPrice = new Prisma.Decimal(
                    input.adjustedUnitPrice ?? previousUnitPrice,
                )
                const quantityChanged = !adjustedQty.equals(previousQty)
                const unitPriceChanged = !adjustedUnitPrice.equals(previousUnitPrice)
                if (!quantityChanged && !unitPriceChanged) {
                    throw new BadRequestException({
                        code: 'SALES_ADJUSTMENT_LINE_UNCHANGED',
                        message: `Dòng ${orderLine.lineNo} chưa thay đổi số lượng hoặc đơn giá.`,
                    })
                }
                return {
                    salesOrderLineId: orderLine.id,
                    previousQty,
                    adjustedQty,
                    previousUnitPrice,
                    adjustedUnitPrice,
                    quantityChanged,
                    unitPriceChanged,
                }
            })
            // Dòng đã xuất mà giảm: chỉ giảm được tới phần đã xuất còn chưa trả lại — báo ngay
            // khi lập phiếu, đừng để tới lúc duyệt mới vỡ.
            if (order.kind !== SalesOrderKind.LOT) {
                for (const line of lines) {
                    if (!line.quantityChanged || !line.adjustedQty.lessThan(line.previousQty)) continue
                    const returnable = await this.returns.returnableQty(tx, line.salesOrderLineId)
                    if (!returnable.greaterThan(0)) continue
                    const decrease = line.previousQty.minus(line.adjustedQty)
                    if (decrease.greaterThan(returnable)) {
                        const orderLine = order.lines.find((row) => row.id === line.salesOrderLineId)!
                        throw new BadRequestException({
                            code: 'SALES_ADJUSTMENT_RETURN_EXCEEDS_ISSUED',
                            message: `Dòng ${orderLine.lineNo}: giảm ${decrease} nhưng chỉ còn ${returnable} đã xuất có thể nhận trả.`,
                        })
                    }
                }
            }
            const created = await tx.salesOrderAdjustment.create({
                data: {
                    adjustmentNo: await this.nextNo(tx, new Date()),
                    salesOrderId: order.id,
                    reason,
                    requestedById: actor.userId,
                    supplementaryVehiclePlate: dto.supplementaryVehiclePlate?.trim() || null,
                    supplementaryDriverName: dto.supplementaryDriverName?.trim() || null,
                    invoiceCorrection: extra.invoiceCorrection,
                    lines: { create: lines },
                },
                select: { id: true, adjustmentNo: true },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER_ADJUSTMENT',
                entityId: created.id,
                eventType: 'REQUEST',
                toStatus: SalesApprovalStatus.PENDING,
                actorId: actor.userId,
                metadata: { salesOrderId: order.id, adjustmentNo: created.adjustmentNo },
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ADJUSTMENT_REVIEW_REQUESTED,
                    aggregateType: 'SALES_ORDER_ADJUSTMENT',
                    aggregateId: created.id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ADJUSTMENT_REVIEW_REQUESTED}:${created.id}`,
                    payload: {
                        entityType: 'SALES_ORDER_ADJUSTMENT',
                        entityId: created.id,
                        workItemSourceType: 'SALES_ORDER_ADJUSTMENT',
                        workItemSourceId: created.id,
                        actionRequired: true,
                        adjustmentNo: created.adjustmentNo,
                        salesOrderId: order.id,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        reason,
                        recipientPermissionCodes: [PERMISSIONS.sales.approveOrder],
                        excludeUserIds: [actor.userId],
                    },
                },
                tx,
            )
            return created.id
        })
        return this.detail(id)
    }

    async approve(id: string, dto: DecideSalesOrderAdjustmentDto, actor: SalesActor) {
        const outcome = await this.prisma.$transaction(async (tx) => {
            const head = await tx.salesOrderAdjustment.findUnique({
                where: { id },
                select: { salesOrderId: true, requestedById: true },
            })
            if (!head) throw new NotFoundException('SALES_ORDER_ADJUSTMENT_NOT_FOUND')
            // Chỉ chặn DUYỆT. Người lập vẫn được từ chối phiếu của mình — đó là cách rút lại
            // một phiếu lập nhầm, vì phiếu điều chỉnh không có thao tác thu hồi riêng.
            assertNotMaker(actor, [head.requestedById], 'phiếu điều chỉnh')
            // Khóa đầu đơn để việc duyệt điều chỉnh không chạy song song với trả về chờ
            // duyệt, huỷ đơn hay một lần duyệt điều chỉnh khác của cùng đơn.
            await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${head.salesOrderId}::uuid FOR UPDATE`
            const now = new Date()
            const claimed = await tx.salesOrderAdjustment.updateMany({
                where: { id, status: SalesApprovalStatus.PENDING },
                data: {
                    status: SalesApprovalStatus.APPROVED,
                    decidedById: actor.userId,
                    decidedAt: now,
                    decisionNote: dto.note?.trim() || null,
                },
            })
            if (!claimed.count) throw new ConflictException('SALES_ORDER_ADJUSTMENT_NOT_PENDING')

            const adjustment = await tx.salesOrderAdjustment.findUnique({
                where: { id },
                include: {
                    lines: { include: { orderLine: true } },
                    salesOrder: {
                        include: {
                            customer: { select: { name: true } },
                            deliveries: {
                                where: { status: 'POSTED' },
                                include: { lines: true },
                            },
                            withdrawals: {
                                include: {
                                    deliveries: {
                                        where: { status: 'POSTED' },
                                        include: { lines: true },
                                    },
                                    invoices: { select: { id: true, status: true } },
                                },
                            },
                            invoices: { select: { id: true, status: true } },
                        },
                    },
                },
            })
            if (!adjustment) throw new NotFoundException('SALES_ORDER_ADJUSTMENT_NOT_FOUND')
            // Phiếu tạo lúc đơn còn hiệu lực, nhưng tới lúc duyệt đơn có thể đã bị huỷ
            // hoặc trả về chờ duyệt — khi đó không được áp thay đổi hay giữ hàng lại.
            const order = adjustment.salesOrder
            if (!order.approvedAt || INACTIVE_ORDER_STATUSES.includes(order.status)) {
                throw new BadRequestException({
                    code: 'SALES_ADJUSTMENT_ORDER_NOT_APPROVED',
                    message: `Đơn ${order.orderNo} đang ở trạng thái ${order.status} — không thể duyệt đơn điều chỉnh.`,
                })
            }

            // Dòng nào đã xuất thật (lệnh xuất cấp đơn đã ghi nhận). Đơn lô xuất theo phiếu rút,
            // đổi tổng lô không đụng tới lệnh xuất nào nên luôn đi đường "chưa xuất".
            const postedDeliveryLines =
                order.kind === SalesOrderKind.LOT
                    ? []
                    : adjustment.salesOrder.deliveries.flatMap((delivery) =>
                          delivery.lines.map((line) => ({ delivery, line })),
                      )
            const postedQtyByLine = new Map<string, Prisma.Decimal>()
            for (const { line } of postedDeliveryLines) {
                postedQtyByLine.set(
                    line.salesOrderLineId,
                    (postedQtyByLine.get(line.salesOrderLineId) ?? new Prisma.Decimal(0)).plus(line.actualQty ?? 0),
                )
            }
            const invoices = [
                ...adjustment.salesOrder.invoices,
                ...adjustment.salesOrder.withdrawals.flatMap((withdrawal) => withdrawal.invoices),
            ]
            const requiresInvoiceCorrection = invoices.some(
                (invoice) => invoice.status === SalesInvoiceStatus.ISSUED,
            )
            let requiresWarehouseCorrection = false
            let changedReservationQty = false
            // Hàng đã xuất rồi mới đổi lượng: tăng → lệnh xuất bổ sung; giảm → phiếu nhập trả.
            const supplementaryLines: Array<{
                salesOrderLineId: string
                lineNo: number
                qty: Prisma.Decimal
                v15Qty: Prisma.Decimal | null
            }> = []
            const returnLines: Array<{ salesOrderLineId: string; lineNo: number; qty: Prisma.Decimal }> = []

            for (const line of adjustment.lines) {
                const postedQty = postedQtyByLine.get(line.salesOrderLineId) ?? new Prisma.Decimal(0)
                const afterIssue = line.quantityChanged && postedQty.greaterThan(0)

                const data: Prisma.SalesOrderLineUpdateInput = {}
                if (line.unitPriceChanged) data.unitPrice = line.adjustedUnitPrice
                if (afterIssue) {
                    // So với lượng đặt HIỆN TẠI (phiếu khác có thể đã đổi từ lúc lập phiếu này).
                    const currentQty = new Prisma.Decimal(line.orderLine.orderedActualQty)
                    const delta = new Prisma.Decimal(line.adjustedQty).minus(currentQty)
                    if (delta.greaterThan(0)) {
                        // Cam kết tăng ngay khi duyệt; hàng được giữ riêng cho lệnh bổ sung.
                        data.orderedActualQty = line.adjustedQty
                        data.orderedV15Qty = line.orderLine.orderedV15Qty
                            ? new Prisma.Decimal(line.orderLine.orderedV15Qty).mul(line.adjustedQty).div(currentQty)
                            : null
                        supplementaryLines.push({
                            salesOrderLineId: line.salesOrderLineId,
                            lineNo: line.orderLine.lineNo,
                            qty: delta,
                            v15Qty: line.orderLine.orderedV15Qty
                                ? new Prisma.Decimal(line.orderLine.orderedV15Qty).mul(delta).div(currentQty)
                                : null,
                        })
                        requiresWarehouseCorrection = true
                    } else if (delta.lessThan(0)) {
                        // Lượng đặt chỉ giảm khi kho xác nhận số thực nhận (xem SalesReturnsService).
                        returnLines.push({
                            salesOrderLineId: line.salesOrderLineId,
                            lineNo: line.orderLine.lineNo,
                            qty: delta.negated(),
                        })
                        requiresWarehouseCorrection = true
                    }
                } else if (line.quantityChanged) {
                    if (order.kind === SalesOrderKind.LOT) {
                        // Lượng lô không được nhỏ hơn phần đã xuất, đã điều chỉnh giảm và
                        // phần đang giữ cho các phiếu rút đã duyệt nhưng kho chưa xuất.
                        const balance = await this.lots.balanceForLine(tx, line.salesOrderLineId)
                        const committed = balance
                            ? new Prisma.Decimal(balance.issuedQty)
                                  .plus(balance.adjustedQty)
                                  .plus(balance.heldQty)
                            : new Prisma.Decimal(0)
                        if (new Prisma.Decimal(line.adjustedQty).lessThan(committed)) {
                            throw new BadRequestException({
                                code: 'SALES_ADJUSTMENT_BELOW_LOT_COMMITTED',
                                message: `Dòng ${line.orderLine.lineNo}: số lượng mới ${line.adjustedQty} nhỏ hơn lượng đã rút/đang giữ ${committed}.`,
                            })
                        }
                    }
                    const oldQty = new Prisma.Decimal(line.orderLine.orderedActualQty)
                    data.orderedActualQty = line.adjustedQty
                    data.orderedV15Qty = line.orderLine.orderedV15Qty
                        ? new Prisma.Decimal(line.orderLine.orderedV15Qty)
                              .mul(line.adjustedQty)
                              .div(oldQty)
                        : null
                    if (order.kind === SalesOrderKind.LOT) {
                        // Đơn lô: đổi tổng lô trước, rồi chỉ nhả phần giữ của đơn lô vượt quá
                        // lượng còn phải phục vụ — không đụng hàng đang giữ cho các lần rút.
                        await tx.salesLotPosition.updateMany({
                            where: { salesOrderLineId: line.salesOrderLineId },
                            data: { totalQty: line.adjustedQty, version: { increment: 1 } },
                        })
                        await this.reservations.trimLotMaster(tx, {
                            salesOrderLineId: line.salesOrderLineId,
                            idempotencyPrefix: `sales-adjustment:${adjustment.id}`,
                            actor,
                            reason: 'Giảm lượng giữ theo đơn điều chỉnh đã duyệt',
                        })
                    } else {
                        await this.reservations.resizeOrderLine(tx, {
                            salesOrderLineId: line.salesOrderLineId,
                            targetQty: new Prisma.Decimal(line.adjustedQty),
                            adjustmentId: adjustment.id,
                            actor,
                        })
                    }
                    changedReservationQty = true
                }
                if (Object.keys(data).length) {
                    await tx.salesOrderLine.update({ where: { id: line.salesOrderLineId }, data })
                }
            }

            // Phần tăng sau xuất: giữ đúng lượng tăng tại kho đã xuất, rồi tạo lệnh xuất bổ sung
            // (mỗi kho một lệnh). Giữ trước reserveOrder để phần này không bị giữ trùng.
            if (supplementaryLines.length) {
                const byWarehouse = new Map<
                    string,
                    { source: (typeof postedDeliveryLines)[number]; lines: Array<(typeof supplementaryLines)[number] & { ownerPartyId: string }> }
                >()
                for (const request of supplementaryLines) {
                    const source = postedDeliveryLines
                        .filter(({ line }) => line.salesOrderLineId === request.salesOrderLineId)
                        .sort(
                            (a, b) =>
                                (b.delivery.deliveredAt?.getTime() ?? 0) - (a.delivery.deliveredAt?.getTime() ?? 0),
                        )[0]
                    const reserved = await this.reservations.reserveForSupplementary(tx, {
                        salesOrderId: adjustment.salesOrderId,
                        salesOrderLineId: request.salesOrderLineId,
                        warehouseId: source.delivery.warehouseId,
                        ownerPartyId: source.line.ownerPartyId,
                        qty: request.qty,
                        v15Qty: request.v15Qty,
                        idempotencyPrefix: `sales-adjustment:${adjustment.id}:supplementary:${request.salesOrderLineId}`,
                        actor,
                    })
                    if (reserved.shortageQty.greaterThan(0)) {
                        throw new BadRequestException({
                            code: 'SALES_ADJUSTMENT_STOCK_INSUFFICIENT',
                            message: `Dòng ${request.lineNo}: không đủ tồn tại kho đã xuất để xuất bổ sung ${request.qty} (thiếu ${reserved.shortageQty}).`,
                        })
                    }
                    const group = byWarehouse.get(source.delivery.warehouseId) ?? { source, lines: [] }
                    group.lines.push({ ...request, ownerPartyId: source.line.ownerPartyId })
                    byWarehouse.set(source.delivery.warehouseId, group)
                }
                for (const [warehouseId, group] of byWarehouse) {
                    await this.deliveries.createSupplementary(tx, {
                        salesOrderId: adjustment.salesOrderId,
                        salesOrderAdjustmentId: adjustment.id,
                        adjustmentNo: adjustment.adjustmentNo,
                        warehouseId,
                        vehiclePlate: adjustment.supplementaryVehiclePlate ?? group.source.delivery.vehiclePlate,
                        driverName: adjustment.supplementaryDriverName ?? group.source.delivery.driverName,
                        lines: group.lines.map((line) => ({
                            salesOrderLineId: line.salesOrderLineId,
                            ownerPartyId: line.ownerPartyId,
                            qty: line.qty,
                            v15Qty: line.v15Qty,
                        })),
                        actor,
                    })
                }
            }
            // Phần giảm sau xuất: phiếu nhập trả chờ kho nhận hàng.
            if (returnLines.length) {
                await this.returns.createForAdjustment(tx, {
                    salesOrderId: adjustment.salesOrderId,
                    salesOrderAdjustmentId: adjustment.id,
                    adjustmentNo: adjustment.adjustmentNo,
                    reason: `Khách giảm lượng theo phiếu điều chỉnh ${adjustment.adjustmentNo}: ${adjustment.reason}`,
                    lines: returnLines,
                    actor,
                })
            }

            // Draft invoices are only snapshots. Remove them from the live flow so the next
            // open recreates prices/quantities from the approved correction.
            await tx.salesInvoice.updateMany({
                where: {
                    status: SalesInvoiceStatus.DRAFT,
                    OR: [
                        { salesOrderId: adjustment.salesOrderId },
                        { withdrawalRequest: { salesOrderId: adjustment.salesOrderId } },
                    ],
                },
                data: { status: SalesInvoiceStatus.CANCELLED, version: { increment: 1 } },
            })

            if (changedReservationQty) {
                const outcome = await this.reservations.reserveOrder(tx, adjustment.salesOrderId, actor)
                // Đơn đã giữ đủ hàng (kho đã có lệnh) hoặc đơn lô (luôn giữ đủ cả lô) mà tăng
                // lượng không giữ đủ thì không duyệt: duyệt xong kho sẽ nhận một lệnh xuất
                // không có hàng. Đơn vốn đang chờ hàng thì cứ đổi và tiếp tục chờ như trước.
                const wasFullyHeld =
                    order.kind === SalesOrderKind.LOT || FULLY_HELD_STATUSES.includes(order.status)
                if (wasFullyHeld && !outcome.fullyReserved) {
                    const shortages = outcome.lines
                        .filter((row) => !new Prisma.Decimal(row.shortageQty).isZero())
                        .map((row) => `${row.productName} tại ${row.warehouseName} thiếu ${row.shortageQty}`)
                    throw new BadRequestException({
                        code: 'SALES_ADJUSTMENT_STOCK_INSUFFICIENT',
                        message: `Không đủ tồn để tăng số lượng: ${shortages.join('; ')}.`,
                        details: outcome.lines,
                    })
                }
                // Lệnh xuất đang chờ kho phải mang lượng mới; đơn lấy 1 lần trước thiếu hàng
                // nay đủ thì tạo lệnh luôn. Đơn lô không có lệnh xuất cấp đơn (xuất theo phiếu rút).
                if (order.kind !== SalesOrderKind.LOT) {
                    await this.deliveries.syncOpenDeliveriesWithOrder(tx, adjustment.salesOrderId, actor, {
                        createIfMissing: order.kind === SalesOrderKind.SINGLE && outcome.fullyReserved,
                    })
                }
                // Trạng thái đơn suy ra từ phiếu kho/giữ hàng; gán cứng sẽ kéo đơn đang
                // giao dở về RESERVED, còn đơn lô phải giữ nguyên CONFIRMED.
                await this.orderStatus.recompute(tx, adjustment.salesOrderId)
            }

            await tx.salesOrderAdjustment.update({
                where: { id: adjustment.id },
                data: {
                    requiresWarehouseCorrection,
                    requiresInvoiceCorrection,
                    appliedAt:
                        requiresWarehouseCorrection || requiresInvoiceCorrection ? null : now,
                },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER_ADJUSTMENT',
                entityId: adjustment.id,
                eventType: 'APPROVE',
                fromStatus: SalesApprovalStatus.PENDING,
                toStatus: SalesApprovalStatus.APPROVED,
                actorId: actor.userId,
                metadata: { requiresWarehouseCorrection, requiresInvoiceCorrection },
            })
            const followUpSummary = requiresWarehouseCorrection
                ? 'Cần tiếp tục xử lý điều chỉnh kho.'
                : requiresInvoiceCorrection
                  ? 'Hệ thống đã dựng hóa đơn điều chỉnh nháp — kế toán kiểm tra và phát hành.'
                  : 'Điều chỉnh đã được áp dụng vào đơn bán.'
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ADJUSTMENT_APPROVED,
                    aggregateType: 'SALES_ORDER_ADJUSTMENT',
                    aggregateId: adjustment.id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ADJUSTMENT_APPROVED}:${adjustment.id}`,
                    payload: {
                        entityType: 'SALES_ORDER_ADJUSTMENT',
                        entityId: adjustment.id,
                        workItemSourceType: 'SALES_ORDER_ADJUSTMENT',
                        workItemSourceId: adjustment.id,
                        resolvedActions: ['REVIEW_SALES_ORDER_ADJUSTMENT'],
                        adjustmentNo: adjustment.adjustmentNo,
                        salesOrderId: adjustment.salesOrderId,
                        orderNo: adjustment.salesOrder.orderNo,
                        customerName: adjustment.salesOrder.customer.name,
                        followUpSummary,
                        recipientUserIds: adjustment.requestedById
                            ? [adjustment.requestedById]
                            : [],
                        // Có hóa đơn điều chỉnh phải phát hành thì kế toán cũng cần biết.
                        ...(requiresInvoiceCorrection && !requiresWarehouseCorrection
                            ? { recipientPermissionCodes: [PERMISSIONS.sales.invoiceIssue] }
                            : {}),
                        excludeUserIds: [actor.userId],
                    },
                },
                tx,
            )
            return { requiresInvoiceCorrection, requiresWarehouseCorrection }
        })

        // Đơn đã có hóa đơn: dựng sẵn hóa đơn điều chỉnh nháp cho kế toán. Chạy sau khi
        // duyệt đã lưu, và lỗi ở đây không làm hỏng lần duyệt — nút "Lập HĐ điều chỉnh"
        // trên phiếu vẫn còn để làm tay. Phần điều chỉnh kho (hàng đã xuất) thì hóa đơn chờ
        // kho xác nhận xong mới dựng, theo số thực tế.
        if (outcome.requiresInvoiceCorrection && !outcome.requiresWarehouseCorrection) {
            try {
                await this.invoices.createAdjustmentDrafts(id, actor)
            } catch (error) {
                this.logger.warn(
                    `Chưa tự dựng được hóa đơn điều chỉnh cho phiếu ${id}: ${error instanceof Error ? error.message : String(error)}`,
                )
            }
        }
        return this.detail(id)
    }

    async reject(id: string, dto: DecideSalesOrderAdjustmentDto, actor: SalesActor) {
        const note = dto.note?.trim()
        if (!note) {
            throw new BadRequestException({
                code: 'SALES_ADJUSTMENT_REJECTION_REASON_REQUIRED',
                message: 'Từ chối đơn điều chỉnh bắt buộc nhập lý do.',
            })
        }
        await this.prisma.$transaction(async (tx) => {
            const adjustment = await tx.salesOrderAdjustment.findUnique({
                where: { id },
                select: {
                    salesOrderId: true,
                    adjustmentNo: true,
                    requestedById: true,
                    salesOrder: { select: { orderNo: true, customer: { select: { name: true } } } },
                },
            })
            if (!adjustment) throw new NotFoundException('SALES_ORDER_ADJUSTMENT_NOT_FOUND')
            const updated = await tx.salesOrderAdjustment.updateMany({
                where: { id, status: SalesApprovalStatus.PENDING },
                data: {
                    status: SalesApprovalStatus.REJECTED,
                    decidedById: actor.userId,
                    decidedAt: new Date(),
                    decisionNote: note,
                },
            })
            if (!updated.count) throw new ConflictException('SALES_ORDER_ADJUSTMENT_NOT_PENDING')
            await this.events.record(tx, {
                entityType: 'SALES_ORDER_ADJUSTMENT',
                entityId: id,
                eventType: 'REJECT',
                fromStatus: SalesApprovalStatus.PENDING,
                toStatus: SalesApprovalStatus.REJECTED,
                actorId: actor.userId,
                reason: note,
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ADJUSTMENT_REJECTED,
                    aggregateType: 'SALES_ORDER_ADJUSTMENT',
                    aggregateId: id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ADJUSTMENT_REJECTED}:${id}`,
                    payload: {
                        entityType: 'SALES_ORDER_ADJUSTMENT',
                        entityId: id,
                        workItemSourceType: 'SALES_ORDER_ADJUSTMENT',
                        workItemSourceId: id,
                        resolvedActions: ['REVIEW_SALES_ORDER_ADJUSTMENT'],
                        adjustmentNo: adjustment.adjustmentNo,
                        salesOrderId: adjustment.salesOrderId,
                        orderNo: adjustment.salesOrder.orderNo,
                        customerName: adjustment.salesOrder.customer.name,
                        decisionNote: note,
                        recipientUserIds: adjustment.requestedById ? [adjustment.requestedById] : [],
                        excludeUserIds: [actor.userId],
                    },
                },
                tx,
            )
        })
        return this.detail(id)
    }
}
