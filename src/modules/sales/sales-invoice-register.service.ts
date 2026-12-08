import { BadRequestException, Injectable } from '@nestjs/common'
import { Prisma, SalesInvoiceAdjustmentDirection, SalesInvoiceDocumentType, SalesInvoiceStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { PRICE_DOC_COMPANY } from 'src/modules/price-bulletins/templates/company-profile'

export type SalesInvoiceRegisterQuery = {
    dateFrom: string
    dateTo: string
    customerPartyId?: string
    productId?: string
    /** ISSUED (mặc định) = đã phát hành (kể cả đã bị thay thế); CANCELLED = đã hủy; ALL = cả hai. */
    status?: 'ISSUED' | 'CANCELLED' | 'ALL'
    taxRateName?: string
    keyword?: string
}

/** Chặn trên để một khoảng ngày quá rộng không kéo cả chục nghìn dòng về trình duyệt. */
const REGISTER_LIMIT = 10000

const TAX_EXEMPT_LABEL = 'KCT'

/** Hóa đơn thay thế đã ra (còn hiệu lực hoặc chính nó cũng đã bị thay thế tiếp). */
const ISSUED_REPLACEMENT: Prisma.SalesInvoiceWhereInput = {
    documentType: SalesInvoiceDocumentType.REPLACEMENT,
    status: { in: [SalesInvoiceStatus.ISSUED, SalesInvoiceStatus.REPLACED] },
}

const lineSelect = Prisma.validator<Prisma.SalesInvoiceLineSelect>()({
    id: true,
    lineNo: true,
    description: true,
    uom: true,
    qty: true,
    unitPrice: true,
    taxRate: true,
    taxRateName: true,
    netAmount: true,
    taxAmount: true,
    lineTotal: true,
    adjustsQty: true,
    product: { select: { code: true } },
    orderLine: { select: { salesOrder: { select: { id: true, orderNo: true } } } },
    invoice: {
        select: {
            id: true,
            invoiceNoInternal: true,
            misaInvoiceNo: true,
            misaSerial: true,
            misaTemplateNo: true,
            invoiceDate: true,
            documentType: true,
            adjustmentDirection: true,
            status: true,
            buyerName: true,
            buyerTaxCode: true,
            customer: { select: { id: true, code: true } },
            originalInvoice: { select: { id: true, invoiceNoInternal: true, misaInvoiceNo: true, invoiceDate: true } },
            corrections: {
                where: ISSUED_REPLACEMENT,
                select: { id: true, invoiceNoInternal: true, misaInvoiceNo: true, invoiceDate: true },
                take: 1,
            },
        },
    },
})

type RegisterLine = Prisma.SalesInvoiceLineGetPayload<{ select: typeof lineSelect }>

const fmtDate = (date: Date) => date.toISOString().slice(0, 10).split('-').reverse().join('/')
const noOf = (invoice: { misaInvoiceNo: string | null; invoiceNoInternal: string }) =>
    invoice.misaInvoiceNo ?? invoice.invoiceNoInternal

/**
 * Bảng kê hóa đơn bán ra: mỗi dòng hàng của hóa đơn là một dòng bảng kê.
 *
 * - Mỗi hóa đơn nằm ở ngày lập của chính nó; số của kỳ đã qua không bao giờ đổi.
 * - Hóa đơn đã hủy hiện được để đối chiếu nhưng không cộng vào tổng.
 * - Hóa đơn điều chỉnh giảm mang dấu âm (số tiền lưu luôn dương, chiều nằm ở adjustmentDirection).
 * - Dòng điều chỉnh chỉ chỉnh giá (adjustsQty = false) không cộng vào tổng số lượng.
 * - Hóa đơn bị thay thế vẫn cộng ở ngày của nó; vào ngày hóa đơn thay thế có thêm một dòng
 *   "ghi giảm" âm đúng bằng nó. Nhờ vậy khoảng ngày nào cũng ra đúng: kỳ cũ giữ số đã kê
 *   khai, kỳ mới ra phần chênh, gộp cả hai thì bằng hóa đơn đang hiệu lực.
 */
@Injectable()
export class SalesInvoiceRegisterService {
    constructor(private readonly prisma: PrismaService) {}

    private toDate(value: string) {
        const date = new Date(`${value.slice(0, 10)}T00:00:00.000Z`)
        if (Number.isNaN(date.getTime())) throw new BadRequestException({ code: 'INVALID_DATE', message: 'Ngày không hợp lệ.' })
        return date
    }

    private taxLabel(line: { taxRateName: string | null; taxRate: Prisma.Decimal | null }) {
        if (line.taxRateName?.trim()) return line.taxRateName.trim()
        if (line.taxRate === null) return TAX_EXEMPT_LABEL
        return `${Number(line.taxRate)}%`
    }

    /** Lọc chung theo khách, mặt hàng, từ khóa — áp cho cả dòng hóa đơn lẫn dòng ghi giảm. */
    private commonWhere(query: SalesInvoiceRegisterQuery): { line: Prisma.SalesInvoiceLineWhereInput; invoice: Prisma.SalesInvoiceWhereInput } {
        const keyword = query.keyword?.trim()
        return {
            line: { productId: query.productId || undefined },
            invoice: {
                customerPartyId: query.customerPartyId || undefined,
                ...(keyword
                    ? {
                          OR: [
                              { misaInvoiceNo: { contains: keyword, mode: 'insensitive' } },
                              { lines: { some: { orderLine: { salesOrder: { orderNo: { contains: keyword, mode: 'insensitive' } } } } } },
                              { invoiceNoInternal: { contains: keyword, mode: 'insensitive' } },
                              { buyerName: { contains: keyword, mode: 'insensitive' } },
                              { buyerTaxCode: { contains: keyword, mode: 'insensitive' } },
                          ],
                      }
                    : {}),
            },
        }
    }

    private related(invoice: RegisterLine['invoice']) {
        const original = invoice.originalInvoice
        if (invoice.documentType === SalesInvoiceDocumentType.ADJUSTMENT && original) {
            return `Điều chỉnh cho HĐ ${noOf(original)} ngày ${fmtDate(original.invoiceDate)}`
        }
        if (invoice.documentType === SalesInvoiceDocumentType.REPLACEMENT && original) {
            const text = `Thay thế cho HĐ ${noOf(original)} ngày ${fmtDate(original.invoiceDate)}`
            const next = invoice.corrections[0]
            return next ? `${text}; bị thay thế bởi HĐ ${noOf(next)}` : text
        }
        const next = invoice.corrections[0]
        if (invoice.status === SalesInvoiceStatus.REPLACED && next) {
            return `Bị thay thế bởi HĐ ${noOf(next)} ngày ${fmtDate(next.invoiceDate)}`
        }
        return null
    }

    private toRow(line: RegisterLine, reversal: boolean) {
        const invoice = line.invoice
        const replacement = invoice.corrections[0]
        const sign = (invoice.adjustmentDirection === SalesInvoiceAdjustmentDirection.DECREASE ? -1 : 1) * (reversal ? -1 : 1)
        // Dòng điều chỉnh chỉ chỉnh giá: số lượng chỉ là căn cứ tính tiền, không phải hàng bán thêm/bớt.
        const countsQty = invoice.documentType !== SalesInvoiceDocumentType.ADJUSTMENT || line.adjustsQty
        return {
            id: reversal ? `${line.id}:replaced` : line.id,
            invoiceId: invoice.id,
            /** INVOICE = dòng của chính hóa đơn; REPLACED_REVERSAL = ghi giảm hóa đơn bị thay thế. */
            rowKind: reversal ? ('REPLACED_REVERSAL' as const) : ('INVOICE' as const),
            lineNo: line.lineNo,
            templateNo: invoice.misaTemplateNo,
            serial: invoice.misaSerial,
            invoiceNo: noOf(invoice),
            invoiceDate: reversal && replacement ? replacement.invoiceDate : invoice.invoiceDate,
            documentType: invoice.documentType,
            adjustmentDirection: invoice.adjustmentDirection,
            status: invoice.status,
            related: reversal && replacement
                ? `Ghi giảm do bị thay thế bởi HĐ ${noOf(replacement)}`
                : this.related(invoice),
            customer: invoice.customer,
            buyerName: invoice.buyerName,
            buyerTaxCode: invoice.buyerTaxCode,
            salesOrderId: line.orderLine.salesOrder.id,
            orderNo: line.orderLine.salesOrder.orderNo,
            productCode: line.product.code,
            description: line.description,
            uom: line.uom,
            qty: sign * Number(line.qty),
            countsQty,
            unitPrice: Number(line.unitPrice),
            taxLabel: this.taxLabel(line),
            netAmount: sign * Number(line.netAmount),
            taxAmount: sign * Number(line.taxAmount),
            lineTotal: sign * Number(line.lineTotal),
        }
    }

    async list(query: SalesInvoiceRegisterQuery) {
        const from = this.toDate(query.dateFrom)
        const to = this.toDate(query.dateTo)
        if (to < from) throw new BadRequestException({ code: 'INVALID_DATE_RANGE', message: 'Đến ngày phải sau Từ ngày.' })

        const issued = [SalesInvoiceStatus.ISSUED, SalesInvoiceStatus.REPLACED]
        const statuses =
            query.status === 'CANCELLED'
                ? [SalesInvoiceStatus.CANCELLED]
                : query.status === 'ALL'
                  ? [...issued, SalesInvoiceStatus.CANCELLED]
                  : issued
        const common = this.commonWhere(query)

        const [lines, reversals] = await Promise.all([
            this.prisma.salesInvoiceLine.findMany({
                where: {
                    ...common.line,
                    invoice: {
                        ...common.invoice,
                        invoiceDate: { gte: from, lte: to },
                        status: { in: statuses },
                    },
                },
                orderBy: [{ invoice: { invoiceDate: 'asc' } }, { invoice: { misaInvoiceNo: 'asc' } }, { lineNo: 'asc' }],
                take: REGISTER_LIMIT + 1,
                select: lineSelect,
            }),
            query.status === 'CANCELLED'
                ? Promise.resolve([] as RegisterLine[])
                : this.prisma.salesInvoiceLine.findMany({
                      where: {
                          ...common.line,
                          invoice: {
                              ...common.invoice,
                              status: SalesInvoiceStatus.REPLACED,
                              corrections: { some: { ...ISSUED_REPLACEMENT, invoiceDate: { gte: from, lte: to } } },
                          },
                      },
                      orderBy: [{ invoice: { invoiceDate: 'asc' } }, { lineNo: 'asc' }],
                      take: REGISTER_LIMIT + 1,
                      select: lineSelect,
                  }),
        ])

        const truncated = lines.length + reversals.length > REGISTER_LIMIT
        const rows = [
            ...lines.map((line) => this.toRow(line, false)),
            ...reversals.map((line) => this.toRow(line, true)),
        ]
            .filter((row) => !query.taxRateName || row.taxLabel === query.taxRateName)
            .sort(
                (a, b) =>
                    a.invoiceDate.getTime() - b.invoiceDate.getTime() ||
                    // Dòng ghi giảm đứng ngay trước hóa đơn thay thế cùng ngày.
                    Number(b.rowKind === 'REPLACED_REVERSAL') - Number(a.rowKind === 'REPLACED_REVERSAL') ||
                    a.invoiceNo.localeCompare(b.invoiceNo, 'vi', { numeric: true }) ||
                    a.lineNo - b.lineNo,
            )
            .slice(0, REGISTER_LIMIT)

        // Tổng chỉ tính hóa đơn còn ghi nhận (kể cả bị thay thế + dòng ghi giảm của nó);
        // tách theo thuế suất để kế toán đối chiếu khi kê khai.
        const effective = rows.filter((row) => row.status !== SalesInvoiceStatus.CANCELLED)
        const byTaxMap = new Map<string, { taxLabel: string; netAmount: number; taxAmount: number; lineTotal: number }>()
        for (const row of effective) {
            const current = byTaxMap.get(row.taxLabel) ?? { taxLabel: row.taxLabel, netAmount: 0, taxAmount: 0, lineTotal: 0 }
            current.netAmount += row.netAmount
            current.taxAmount += row.taxAmount
            current.lineTotal += row.lineTotal
            byTaxMap.set(row.taxLabel, current)
        }

        return {
            // Tiêu đề bảng kê khi xuất Excel, theo mẫu MISA (tên, MST, địa chỉ người nộp thuế).
            company: { name: PRICE_DOC_COMPANY.name, taxCode: PRICE_DOC_COMPANY.taxCode, address: PRICE_DOC_COMPANY.fullAddress },
            rows,
            truncated,
            totals: {
                invoiceCount: new Set(effective.filter((row) => row.rowKind === 'INVOICE').map((row) => row.invoiceId)).size,
                cancelledCount: new Set(rows.filter((row) => row.status === SalesInvoiceStatus.CANCELLED).map((row) => row.invoiceId)).size,
                qty: effective.filter((row) => row.countsQty).reduce((sum, row) => sum + row.qty, 0),
                netAmount: effective.reduce((sum, row) => sum + row.netAmount, 0),
                taxAmount: effective.reduce((sum, row) => sum + row.taxAmount, 0),
                lineTotal: effective.reduce((sum, row) => sum + row.lineTotal, 0),
            },
            byTaxRate: [...byTaxMap.values()].sort((left, right) => left.taxLabel.localeCompare(right.taxLabel, 'vi', { numeric: true })),
        }
    }
}
