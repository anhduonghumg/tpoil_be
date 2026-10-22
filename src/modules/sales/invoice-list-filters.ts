import { BadRequestException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { InvoiceColumnFiltersDto, ListSalesInvoicesQueryDto } from './dto/sales-invoice.dto'

export function invoiceDateRange(query: InvoiceColumnFiltersDto) {
    const from = query.orderDateFrom ? new Date(query.orderDateFrom.slice(0, 10) + 'T00:00:00.000Z') : undefined
    const until = query.orderDateTo ? new Date(query.orderDateTo.slice(0, 10) + 'T00:00:00.000Z') : undefined
    if (from && until && from > until) throw new BadRequestException('INVOICE_DATE_RANGE_INVALID')
    if (query.minTotal != null && query.maxTotal != null && query.minTotal > query.maxTotal) throw new BadRequestException('INVOICE_TOTAL_RANGE_INVALID')
    if (until) until.setUTCDate(until.getUTCDate() + 1)
    return { from, until }
}

/** Added as AND clauses, preserving cancelled-draft visibility and all business filters. */
export function invoiceColumnWhere(query: ListSalesInvoicesQueryDto): Prisma.SalesInvoiceWhereInput[] {
    const result: Prisma.SalesInvoiceWhereInput[] = []
    const { from, until } = invoiceDateRange(query)
    const orderNo = query.orderNo?.trim()
    if (orderNo) {
        const contains = { contains: orderNo, mode: 'insensitive' as const }
        result.push({ OR: [{ salesOrder: { orderNo: contains } }, { withdrawalRequest: { requestNo: contains } }, { withdrawalRequest: { salesOrder: { orderNo: contains } } }] })
    }
    const invoiceNo = query.invoiceNo?.trim()
    if (invoiceNo) {
        const contains = { contains: invoiceNo, mode: 'insensitive' as const }
        result.push({ OR: [{ misaInvoiceNo: contains }, { invoiceNoInternal: contains }] })
    }
    const product = query.productKeyword?.trim()
    if (product) {
        const contains = { contains: product, mode: 'insensitive' as const }
        result.push({ lines: { some: { OR: [{ product: { code: contains } }, { product: { name: contains } }, { description: contains }] } } })
    }
    if (from || until) {
        const date = { ...(from ? { gte: from } : {}), ...(until ? { lt: until } : {}) }
        result.push({ OR: [{ salesOrder: { orderDate: date } }, { salesOrderId: null, withdrawalRequest: { salesOrder: { orderDate: date } } }] })
    }
    if (query.minTotal != null || query.maxTotal != null) result.push({ grandTotal: { ...(query.minTotal != null ? { gte: query.minTotal } : {}), ...(query.maxTotal != null ? { lte: query.maxTotal } : {}) } })
    return result
}

/** Sources are already fully assembled by listUnissued: apply before slicing and credit checks. */
export function filterUnissuedInvoices<T extends { sourceNo: string; sourceDate: Date; itemCodes: string[]; estimatedGrandTotal: string | number }>(items: T[], query: InvoiceColumnFiltersDto): T[] {
    const { from, until } = invoiceDateRange(query)
    const orderNo = query.orderNo?.trim().toLocaleLowerCase('vi')
    const product = query.productKeyword?.trim().toLocaleLowerCase('vi')
    return items.filter((row) => {
        if (orderNo && !row.sourceNo.toLocaleLowerCase('vi').includes(orderNo)) return false
        if (product && !row.itemCodes.some((code) => code.toLocaleLowerCase('vi').includes(product))) return false
        if (from && row.sourceDate < from || until && row.sourceDate >= until) return false
        const amount = new Prisma.Decimal(row.estimatedGrandTotal)
        return !(query.minTotal != null && amount.lessThan(query.minTotal) || query.maxTotal != null && amount.greaterThan(query.maxTotal))
    })
}
