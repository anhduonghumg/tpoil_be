import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma, SalesDeliveryStatus, SalesOrderKind, SalesOrderStatus, SalesReturnStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { type HtmlDecorator, PRINT_BATCH_LIMIT, SalesOrderPrintService } from '../sales-order-print.service'
import { debtClosing, renderDebtReconciliationHtml } from '../templates/debt-reconciliation.template'
import { renderLotDeliveryListHtml } from '../templates/lot-delivery-list.template'
import { renderOrderListHtml } from '../templates/order-list.template'
import type { CustomerOrdersFilterDto, CustomerOrdersForPrintQueryDto, OrderListPrintQueryDto, PrintCustomerOrdersDto } from './dto/sales-documents-print.dto'
import { companyParty, type PrintParty, type PrintRenderOptions } from './print-common'
import { ORDER_KIND_LABELS, type OrderPrintKind } from './sales-print-template.definitions'
import { SalesPrintTemplatesService } from './sales-print-templates.service'

const VN_OFFSET_MS = 7 * 60 * 60 * 1000

/** "YYYY-MM-DD" → mốc 00:00 giờ Việt Nam của ngày đó (UTC). */
function vnStartOfDay(text: string) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? '')
    if (!match) throw new BadRequestException({ code: 'PRINT_DATE_INVALID', message: 'Ngày phải có dạng YYYY-MM-DD.' })
    return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) - VN_OFFSET_MS)
}
/** Ngày lịch (UTC 00:00) để in. */
const calendarDay = (text: string) => new Date(vnStartOfDay(text).getTime() + VN_OFFSET_MS)
const DAY_MS = 24 * 60 * 60 * 1000

export type RepresentativeOverride = { repAName?: string; repATitle?: string; repBName?: string; repBTitle?: string }

/** Không bao giờ in. */
const CLOSED_STATUSES: SalesOrderStatus[] = ['CANCELLED', 'REJECTED']
/** Ẩn mặc định, người dùng tự bật để gửi khách xem trước. */
const UNAPPROVED_STATUSES: SalesOrderStatus[] = ['DRAFT', 'PENDING_REVIEW']
/** Thứ tự sổ sách; thêm id để chia trang / chia phần không bao giờ lặp hoặc sót đơn. */
const ORDER_SEQUENCE: Prisma.SalesOrderOrderByWithRelationInput[] = [{ orderDate: 'asc' }, { orderNo: 'asc' }, { id: 'asc' }]
const ORDER_LIST_LIMIT = 3000
/** Số chứng từ tối đa mỗi lần "In (KS)" — ký nền từng cái, nhiều quá thì chờ lâu. */
export const SIGNING_BATCH_LIMIT = 300

/** Loại mẫu in đơn theo loại đơn / cách xuất hóa đơn / có cước. */
const ORDER_KIND_FILTER: Record<OrderPrintKind, Prisma.SalesOrderWhereInput> = {
    RETAIL_ORDER: { kind: { not: SalesOrderKind.LOT }, hasTransportFee: false },
    RETAIL_FREIGHT_ORDER: { kind: { not: SalesOrderKind.LOT }, hasTransportFee: true },
    // Không dùng NOT: SQL sẽ loại luôn đơn chưa chọn cách xuất hóa đơn (null).
    LOT_ORDER: { kind: SalesOrderKind.LOT, OR: [{ lotInvoiceMode: null }, { lotInvoiceMode: 'ON_CONFIRMATION' }] },
    LOT_PROGRESS_ORDER: { kind: SalesOrderKind.LOT, lotInvoiceMode: 'ON_WITHDRAWAL' },
}

/**
 * Chứng từ in từ màn khách hàng ngoài đơn đặt hàng: biên bản đối chiếu công nợ, bảng kê giao nhận
 * hàng lô theo hóa đơn; kèm danh sách đơn / hóa đơn của khách để chọn in.
 */
@Injectable()
export class SalesDocumentsPrintService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly print: SalesOrderPrintService,
        private readonly templates: SalesPrintTemplatesService,
    ) {}

    private async customerParty(customerPartyId: string): Promise<PrintParty> {
        const party = await this.prisma.party.findUnique({
            where: { id: customerPartyId },
            select: { name: true, taxCode: true, billingAddress: true, shippingAddress: true },
        })
        if (!party) throw new NotFoundException('CUSTOMER_NOT_FOUND')
        return {
            name: party.name,
            address: party.billingAddress ?? party.shippingAddress ?? '',
            taxCode: party.taxCode ?? '',
            representativeName: '',
            representativeTitle: '',
        }
    }

    /** Đại diện hai bên: người nhập lúc in, không nhập thì bên mình lấy theo người phụ trách khách. */
    private async applyRepresentatives(
        customerPartyId: string,
        source: Parameters<SalesPrintTemplatesService['representative']>[1],
        ours: PrintParty,
        theirs: PrintParty,
        override: RepresentativeOverride,
    ) {
        if (override.repAName?.trim()) {
            ours.representativeName = override.repAName.trim()
            ours.representativeTitle = override.repATitle?.trim() ?? ''
        } else {
            const representative = await this.templates.representative(customerPartyId, source)
            ours.representativeName = representative.name
            ours.representativeTitle = override.repATitle?.trim() || representative.title
        }
        theirs.representativeName = override.repBName?.trim() ?? ''
        theirs.representativeTitle = override.repBTitle?.trim() ?? ''
    }

    private ordersWhere(filter: CustomerOrdersFilterDto, ignoreKeyword = false): Prisma.SalesOrderWhereInput {
        if (filter.dateFrom > filter.dateTo) throw new BadRequestException({ code: 'PRINT_PERIOD_INVALID', message: 'Ngày cuối kỳ phải sau ngày đầu kỳ.' })
        const keyword = ignoreKeyword ? '' : (filter.keyword?.trim() ?? '')
        return {
            customerPartyId: filter.customerPartyId,
            status: { notIn: filter.includeUnapproved ? CLOSED_STATUSES : [...CLOSED_STATUSES, ...UNAPPROVED_STATUSES] },
            orderDate: { gte: new Date(filter.dateFrom), lte: new Date(filter.dateTo) },
            AND: [
                { OR: filter.kinds.map((kind) => ORDER_KIND_FILTER[kind]) },
                ...(keyword
                    ? [
                          {
                              OR: [
                                  { orderNo: { contains: keyword, mode: 'insensitive' as const } },
                                  { lines: { some: { vehiclePlate: { contains: keyword, mode: 'insensitive' as const } } } },
                              ],
                          },
                      ]
                    : []),
            ],
        }
    }

    private orderKind(order: { kind: SalesOrderKind; lotInvoiceMode: string | null; hasTransportFee: boolean }): OrderPrintKind {
        if (order.kind === SalesOrderKind.LOT) return order.lotInvoiceMode === 'ON_WITHDRAWAL' ? 'LOT_PROGRESS_ORDER' : 'LOT_ORDER'
        return order.hasTransportFee ? 'RETAIL_FREIGHT_ORDER' : 'RETAIL_ORDER'
    }

    /** Thành tiền như tờ đơn: Σ SL × (giá bán − CK chốt), làm tròn đồng. */
    private orderAmount(lines: Array<{ orderedActualQty: Prisma.Decimal | null; unitPrice: Prisma.Decimal | null; discountAmount: Prisma.Decimal | null }>) {
        const total = lines.reduce(
            (sum, line) => sum.plus(new Prisma.Decimal(line.orderedActualQty ?? 0).mul(new Prisma.Decimal(line.unitPrice ?? 0).minus(line.discountAmount ?? 0))),
            new Prisma.Decimal(0),
        )
        return Math.round(total.toNumber())
    }

    /** Đơn của khách để chọn in: một trang danh sách, kèm số đơn và tổng tiền của cả tập đang lọc. */
    async customerOrders(query: CustomerOrdersForPrintQueryDto) {
        const where = this.ordersWhere(query)
        const pageSize = query.pageSize ?? 20
        const amountLines = { select: { orderedActualQty: true, unitPrice: true, discountAmount: true } } as const
        const [all, rows, unapprovedCount] = await Promise.all([
            this.prisma.salesOrder.findMany({ where, select: { lines: amountLines } }),
            this.prisma.salesOrder.findMany({
                where,
                orderBy: ORDER_SEQUENCE,
                skip: ((query.page ?? 1) - 1) * pageSize,
                take: pageSize,
                select: {
                    id: true,
                    orderNo: true,
                    orderDate: true,
                    status: true,
                    kind: true,
                    lotInvoiceMode: true,
                    hasTransportFee: true,
                    lines: { orderBy: { lineNo: 'asc' }, select: { ...amountLines.select, vehiclePlate: true } },
                },
            }),
            // Đang ẩn đơn chưa duyệt thì cho biết có bao nhiêu đơn bị ẩn.
            query.includeUnapproved
                ? 0
                : this.prisma.salesOrder.count({ where: { ...this.ordersWhere({ ...query, includeUnapproved: true }), status: { in: UNAPPROVED_STATUSES } } }),
        ])
        return {
            total: all.length,
            totalAmount: all.reduce((sum, order) => sum + this.orderAmount(order.lines), 0),
            hiddenUnapproved: unapprovedCount,
            partSize: PRINT_BATCH_LIMIT,
            items: rows.map((order) => ({
                id: order.id,
                orderNo: order.orderNo,
                orderDate: order.orderDate,
                status: order.status,
                printKind: this.orderKind(order),
                vehiclePlates: [...new Set(order.lines.map((line) => line.vehiclePlate?.trim()).filter((plate): plate is string => Boolean(plate)))],
                totalAmount: this.orderAmount(order.lines),
            })),
        }
    }

    /** In từng tờ đơn: các đơn đã chọn, hoặc tất cả đơn khớp điều kiện (mỗi file tối đa PRINT_BATCH_LIMIT đơn). */
    async customerOrdersPdf(dto: PrintCustomerOrdersDto) {
        return (await this.customerOrdersPrint(dto)).render()
    }

    /** Các đơn sẽ in (để ghi lần in / chặn in trùng) + hàm dựng PDF. */
    async customerOrdersPrint(dto: PrintCustomerOrdersDto) {
        const ids = dto.ids?.length ? [...new Set(dto.ids)] : null
        // Đơn đã tick có thể tìm bằng nhiều từ khóa khác nhau, nên không lọc lại theo từ khóa.
        const where = this.ordersWhere(dto, Boolean(ids))
        const part = ids ? 1 : (dto.part ?? 1)
        const orders = await this.prisma.salesOrder.findMany({
            where: ids ? { AND: [where, { id: { in: ids } }] } : where,
            orderBy: ORDER_SEQUENCE,
            skip: (part - 1) * PRINT_BATCH_LIMIT,
            take: PRINT_BATCH_LIMIT,
            select: { id: true },
        })
        if (!orders.length) throw new BadRequestException({ code: 'PRINT_BATCH_EMPTY', message: 'Không có đơn nào khớp điều kiện in.' })
        if (ids && orders.length !== ids.length) {
            throw new BadRequestException({ code: 'PRINT_ORDERS_CHANGED', message: 'Có đơn vừa bị hủy, từ chối hoặc đổi loại. Tải lại danh sách rồi chọn lại.' })
        }
        const templateId = dto.kinds.length === 1 ? dto.templateId : undefined
        const orderIds = orders.map((order) => order.id)
        const fileName = `don-dat-hang-${dto.dateFrom}-${dto.dateTo}${part > 1 ? `-phan-${part}` : ''}.pdf`
        return {
            orderIds,
            render: async (decorate?: HtmlDecorator) => ({ buffer: await this.print.renderOrdersPdf(orderIds, templateId, decorate), fileName }),
        }
    }

    /** Bảng kê đơn đặt hàng trong kỳ: mỗi đơn một dòng. */
    async orderListPdf(query: OrderListPrintQueryDto) {
        const doc = await this.orderListDocument(query)
        return { buffer: await this.print.renderMergedPdf([doc.html()]), fileName: doc.fileName }
    }

    /** Dữ liệu + mẫu + HTML của bảng kê đơn đặt hàng (dùng chung cho in và ký số). */
    async orderListDocument(query: OrderListPrintQueryDto & { documentDate?: string }) {
        const where = this.ordersWhere(query)
        const orders = await this.prisma.salesOrder.findMany({
            where,
            orderBy: ORDER_SEQUENCE,
            take: ORDER_LIST_LIMIT + 1,
            select: {
                orderNo: true,
                orderDate: true,
                status: true,
                kind: true,
                lotInvoiceMode: true,
                hasTransportFee: true,
                lines: { orderBy: { lineNo: 'asc' }, select: { orderedActualQty: true, unitPrice: true, discountAmount: true, product: { select: { name: true, uom: true } } } },
            },
        })
        if (!orders.length) throw new BadRequestException({ code: 'PRINT_BATCH_EMPTY', message: 'Không có đơn nào khớp điều kiện in.' })
        if (orders.length > ORDER_LIST_LIMIT) {
            throw new BadRequestException({ code: 'PRINT_BATCH_TOO_LARGE', message: `Bảng kê tối đa ${ORDER_LIST_LIMIT} đơn. Hãy chọn khoảng ngày ngắn hơn.` })
        }
        const seller = companyParty()
        const [content, buyer] = await Promise.all([
            this.templates.resolve('ORDER_LIST', query.customerPartyId, query.templateId),
            this.customerParty(query.customerPartyId),
        ])
        await this.applyRepresentatives(query.customerPartyId, content.representativeSource, seller, buyer, query)
        const data = {
            periodFrom: calendarDay(query.dateFrom),
            periodTo: calendarDay(query.dateTo),
            documentDate: query.documentDate ? calendarDay(query.documentDate) : new Date(),
            seller,
            buyer,
            rows: orders.map((order) => ({
                orderDate: order.orderDate,
                orderNo: order.orderNo,
                kindLabel: ORDER_KIND_LABELS[this.orderKind(order)],
                approved: !UNAPPROVED_STATUSES.includes(order.status),
                lines: order.lines.map((line) => ({ productName: line.product.name, uom: line.product.uom ?? '', qty: Number(line.orderedActualQty ?? 0) })),
                totalAmount: this.orderAmount(order.lines),
            })),
        }
        return {
            data,
            content,
            html: (options: PrintRenderOptions = {}) => renderOrderListHtml(data, content, options),
            fileName: `bang-ke-don-hang-${query.dateFrom}-${query.dateTo}.pdf`,
        }
    }

    /** Đơn đã duyệt (chưa hủy) khớp điều kiện, để "In (KS)": mỗi đơn một chứng từ ký. */
    async orderIdsForSigning(filter: CustomerOrdersFilterDto & { ids?: string[] }) {
        const ids = filter.ids?.length ? [...new Set(filter.ids)] : null
        const where = this.ordersWhere({ ...filter, includeUnapproved: false }, Boolean(ids))
        const orders = await this.prisma.salesOrder.findMany({
            where: ids ? { AND: [where, { id: { in: ids } }] } : where,
            orderBy: ORDER_SEQUENCE,
            take: SIGNING_BATCH_LIMIT + 1,
            select: { id: true },
        })
        if (orders.length > SIGNING_BATCH_LIMIT) {
            throw new BadRequestException({ code: 'SIGNING_BATCH_TOO_LARGE', message: `Mỗi lần tối đa ${SIGNING_BATCH_LIMIT} đơn. Hãy chọn khoảng ngày ngắn hơn.` })
        }
        return orders.map((order) => order.id)
    }

    /** Hóa đơn đã phát hành của đơn lô (theo cả lô, hoặc theo từng lần rút) của khách. */
    async lotInvoices(customerPartyId: string) {
        const invoices = await this.prisma.salesInvoice.findMany({
            where: {
                customerPartyId,
                status: 'ISSUED',
                documentType: { in: ['ORIGINAL', 'REPLACEMENT'] },
                OR: [{ salesOrder: { kind: SalesOrderKind.LOT } }, { withdrawalRequestId: { not: null } }],
            },
            orderBy: [{ invoiceDate: 'desc' }],
            take: 300,
            select: {
                id: true,
                misaInvoiceNo: true,
                invoiceNoInternal: true,
                invoiceDate: true,
                salesOrder: { select: { orderNo: true } },
                withdrawalRequest: { select: { requestNo: true, salesOrder: { select: { orderNo: true } } } },
            },
        })
        return {
            items: invoices.map((invoice) => ({
                id: invoice.id,
                invoiceNo: invoice.misaInvoiceNo ?? invoice.invoiceNoInternal,
                invoiceDate: invoice.invoiceDate,
                orderNo: invoice.salesOrder?.orderNo ?? invoice.withdrawalRequest?.salesOrder?.orderNo ?? null,
                withdrawalNo: invoice.withdrawalRequest?.requestNo ?? null,
            })),
        }
    }

    /**
     * Công nợ phải thu của khách theo sổ phải thu, chia như biên bản:
     * đầu kỳ, phải thu từ bán hàng (ghi nhận), phải thu khác, thu tiền (trừ thu tiền bị hủy), giảm khác.
     * Cùng cách tính với màn Công nợ (ReceivablesService.creditManagement) để hai nơi ra một số:
     * chỉ tính khoản phải thu, không bù khoản khách trả trước. Khác một chỗ: số dư đầu nhập lúc
     * chuyển hệ thống luôn nằm ở đầu kỳ, không ghi là bán hàng trong kỳ.
     */
    async debtNumbers(customerPartyId: string, dateFrom: string, dateTo: string) {
        const from = vnStartOfDay(dateFrom)
        const toExclusive = new Date(vnStartOfDay(dateTo).getTime() + DAY_MS)
        if (toExclusive <= from) throw new BadRequestException({ code: 'PRINT_PERIOD_INVALID', message: 'Ngày cuối kỳ phải sau ngày đầu kỳ.' })

        const entries = await this.prisma.receivableLedgerEntry.findMany({
            where: { openItem: { customerPartyId, settlementType: 'RECEIVABLE' }, effectiveAt: { lt: toExclusive } },
            select: {
                type: true,
                amountDelta: true,
                effectiveAt: true,
                allocationId: true,
                reversalOf: { select: { type: true } },
                openItem: { select: { sourceType: true } },
            },
        })

        const totals = { opening: 0, salesIncrease: 0, otherIncrease: 0, collected: 0, otherDecrease: 0 }
        for (const entry of entries) {
            const value = Number(entry.amountDelta)
            const openingBalance = entry.type === 'OPEN' && entry.openItem.sourceType === 'OPENING_BALANCE'
            if (entry.effectiveAt < from || openingBalance) {
                totals.opening += value
                continue
            }
            const receiptReversal = entry.type === 'REVERSAL' && (entry.reversalOf?.type === 'RECEIPT' || (!entry.reversalOf && entry.allocationId != null && value > 0))
            if (entry.type === 'OPEN') totals.salesIncrease += value
            else if (entry.type === 'RECEIPT') totals.collected -= value
            else if (receiptReversal) totals.collected -= value
            else if (entry.type === 'FX_DIFFERENCE' && value > 0) totals.otherIncrease += value
            else totals.otherDecrease -= value
        }
        // Kỳ này chỉ đảo lại khoản giảm của kỳ trước: là tăng khác, không in số giảm âm.
        if (totals.otherDecrease < 0) {
            totals.otherIncrease -= totals.otherDecrease
            totals.otherDecrease = 0
        }
        return totals
    }

    async debtReconciliationPdf(
        query: { customerPartyId: string; dateFrom: string; dateTo: string; documentDate?: string; templateId?: string } & RepresentativeOverride,
    ) {
        const doc = await this.debtReconciliationDocument(query)
        return { buffer: await this.print.renderMergedPdf([doc.html()]), fileName: doc.fileName, closing: doc.closing }
    }

    async debtReconciliationDocument(
        query: { customerPartyId: string; dateFrom: string; dateTo: string; documentDate?: string; templateId?: string } & RepresentativeOverride,
    ) {
        const seller = companyParty()
        const [content, buyer, numbers] = await Promise.all([
            this.templates.resolve('DEBT_RECONCILIATION', query.customerPartyId, query.templateId),
            this.customerParty(query.customerPartyId),
            this.debtNumbers(query.customerPartyId, query.dateFrom, query.dateTo),
        ])
        await this.applyRepresentatives(query.customerPartyId, content.representativeSource, seller, buyer, query)
        const data = {
            periodFrom: calendarDay(query.dateFrom),
            periodTo: calendarDay(query.dateTo),
            documentDate: query.documentDate ? calendarDay(query.documentDate) : new Date(),
            seller,
            buyer,
            ...numbers,
        }
        return {
            data,
            content,
            html: (options: PrintRenderOptions = {}) => renderDebtReconciliationHtml(data, content, options),
            fileName: `doi-chieu-cong-no-${query.dateFrom}-${query.dateTo}.pdf`,
            closing: debtClosing(data),
        }
    }

    async lotDeliveryListPdf(query: { invoiceId: string; templateId?: string } & RepresentativeOverride) {
        const doc = await this.lotDeliveryDocument(query)
        return { buffer: await this.print.renderMergedPdf([doc.html()]), fileName: doc.fileName }
    }

    async lotDeliveryDocument(query: { invoiceId: string; templateId?: string } & RepresentativeOverride) {
        const invoice = await this.prisma.salesInvoice.findUnique({
            where: { id: query.invoiceId },
            select: {
                customerPartyId: true,
                salesOrderId: true,
                withdrawalRequestId: true,
                misaInvoiceNo: true,
                invoiceNoInternal: true,
                invoiceDate: true,
                issuedAt: true,
                buyerName: true,
                buyerTaxCode: true,
                buyerAddress: true,
                salesOrder: { select: { kind: true } },
            },
        })
        if (!invoice) throw new NotFoundException('SALES_INVOICE_NOT_FOUND')
        if (!invoice.withdrawalRequestId && invoice.salesOrder?.kind !== SalesOrderKind.LOT) {
            throw new BadRequestException({ code: 'LOT_DELIVERY_INVOICE_NOT_LOT', message: 'Hóa đơn này không thuộc đơn lô.' })
        }

        // Hóa đơn theo từng lần rút: kê chuyến của lần rút đó; hóa đơn cả lô: kê mọi chuyến rút của lô.
        const deliveries = await this.prisma.salesDelivery.findMany({
            where: {
                status: SalesDeliveryStatus.POSTED,
                ...(invoice.withdrawalRequestId
                    ? { withdrawalRequestId: invoice.withdrawalRequestId }
                    : { salesOrderId: invoice.salesOrderId!, withdrawalRequestId: { not: null } }),
            },
            orderBy: [{ deliveredAt: 'asc' }, { createdAt: 'asc' }],
            select: {
                deliveredAt: true,
                confirmedAt: true,
                updatedAt: true,
                vehiclePlate: true,
                driverName: true,
                vehicle: { select: { licensePlate: true } },
                driver: { select: { fullName: true } },
                warehouse: { select: { name: true } },
                lines: { orderBy: { lineNo: 'asc' }, select: { actualQty: true, orderLine: { select: { product: { select: { name: true } } } } } },
            },
        })
        const returns = await this.prisma.salesReturn.findMany({
            where: {
                status: SalesReturnStatus.POSTED,
                delivery: invoice.withdrawalRequestId
                    ? { withdrawalRequestId: invoice.withdrawalRequestId }
                    : { salesOrderId: invoice.salesOrderId!, withdrawalRequestId: { not: null } },
            },
            select: {
                receivedAt: true,
                confirmedAt: true,
                warehouse: { select: { name: true } },
                delivery: { select: { vehiclePlate: true, driverName: true } },
                lines: { select: { actualQty: true, orderLine: { select: { product: { select: { name: true } } } } } },
            },
        })
        // Hàng trả lại ghi dòng âm, cùng cách với bảng kê hàng gửi theo tháng.
        const returnRows = returns.flatMap((row) => {
            const date = row.receivedAt ?? row.confirmedAt
            if (!date) return []
            return row.lines
                .filter((line) => Number(line.actualQty ?? 0))
                .map((line) => ({
                    date,
                    vehiclePlate: row.delivery.vehiclePlate ?? '',
                    driverName: `${row.delivery.driverName ?? ''} (trả lại)`.trim(),
                    qty: -Number(line.actualQty),
                    productName: line.orderLine.product.name,
                    warehouseName: row.warehouse.name,
                }))
        })
        const deliveryRows = deliveries.flatMap((delivery) =>
            delivery.lines
                .filter((line) => Number(line.actualQty ?? 0))
                .map((line) => ({
                    date: delivery.deliveredAt ?? delivery.confirmedAt ?? delivery.updatedAt,
                    vehiclePlate: delivery.vehiclePlate ?? delivery.vehicle?.licensePlate ?? '',
                    driverName: delivery.driverName ?? delivery.driver?.fullName ?? '',
                    qty: Number(line.actualQty),
                    productName: line.orderLine.product.name,
                    warehouseName: delivery.warehouse.name,
                })),
        )
        const rows = [...deliveryRows, ...returnRows].sort((left, right) => left.date.getTime() - right.date.getTime())

        const seller = companyParty()
        const content = await this.templates.resolve('LOT_DELIVERY_LIST', invoice.customerPartyId, query.templateId)
        // Bên mua lấy đúng thông tin đã in trên hóa đơn.
        const buyer: PrintParty = {
            name: invoice.buyerName,
            address: invoice.buyerAddress ?? '',
            taxCode: invoice.buyerTaxCode ?? '',
            representativeName: '',
            representativeTitle: '',
        }
        await this.applyRepresentatives(invoice.customerPartyId, content.representativeSource, seller, buyer, query)
        const invoiceNo = invoice.misaInvoiceNo ?? invoice.invoiceNoInternal
        const invoiceDate = invoice.invoiceDate ?? invoice.issuedAt
        const data = { invoiceNo, invoiceDate, seller, buyer, rows }
        return {
            data,
            content,
            customerPartyId: invoice.customerPartyId,
            invoiceNo,
            invoiceDate,
            html: (options: PrintRenderOptions = {}) => renderLotDeliveryListHtml(data, content, options),
            fileName: `bang-ke-giao-nhan-${invoiceNo}.pdf`,
        }
    }
}
