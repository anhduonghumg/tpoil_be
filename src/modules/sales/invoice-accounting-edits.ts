import { BadRequestException, ConflictException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { createHash } from 'crypto'
import { InvoiceSourceDto } from './dto/sales-invoice.dto'

type EditableLine = {
    salesOrderLineId: string; salesDeliveryLineId: string | null; description: string;
    uom?: string;
    sourceLineNo?: number;
    qty: Prisma.Decimal; unitPrice: Prisma.Decimal; discountAmount: Prisma.Decimal;
    taxRate: Prisma.Decimal | null; netAmount: Prisma.Decimal; taxAmount: Prisma.Decimal; lineTotal: Prisma.Decimal;
}
export const accountingLineKey = (line: Pick<EditableLine, 'salesOrderLineId' | 'salesDeliveryLineId' | 'sourceLineNo'>) =>
    `${line.salesOrderLineId}:${line.salesDeliveryLineId ?? ''}${line.sourceLineNo ? `:${line.sourceLineNo}` : ''}`

export function invoiceSourceFingerprint(draft: { order: unknown; lines: EditableLine[]; totals: unknown }) {
    // Only invoice-affecting source data. Decimal serializes as an exact string.
    const order = draft.order as any
    return createHash('sha256').update(JSON.stringify({
        customer: order.customer, currency: order.currency, lines: draft.lines, totals: draft.totals,
    })).digest('hex')
}

export function applyInvoiceAccountingEdits<T extends EditableLine>(draft: { lines: T[]; totals: any }, source: InvoiceSourceDto, fingerprint: string, requireReason = false) {
    if (source.expectedFingerprint && source.expectedFingerprint !== fingerprint) {
        throw new ConflictException({ code: 'INVOICE_SOURCE_CHANGED', message: 'Dữ liệu nguồn đã thay đổi. Tải lại và kiểm tra trước khi phát hành.' })
    }
    if (!source.lineEdits) return { ...draft, changed: false }
    if (!source.expectedFingerprint) throw new BadRequestException('Thiếu phiên bản dữ liệu xem trước.')
    const sourceLines = draft.lines.map((line, index) => ({ ...line, sourceLineNo: index + 1 }))
    const originals = new Map(sourceLines.map(line => [accountingLineKey(line), line]))
    const edits = new Map<string, NonNullable<InvoiceSourceDto['lineEdits']>[number]>()
    for (const edit of source.lineEdits) {
        const matches = sourceLines.filter(line => line.salesOrderLineId === edit.salesOrderLineId && line.salesDeliveryLineId === (edit.salesDeliveryLineId ?? null))
        const sourceLineNo = edit.sourceLineNo ?? (matches.length === 1 ? matches[0].sourceLineNo : undefined)
        const key = accountingLineKey({ ...edit, sourceLineNo, salesDeliveryLineId: edit.salesDeliveryLineId ?? null })
        if (!originals.has(key) || edits.has(key)) throw new BadRequestException('Dòng sửa không thuộc chứng từ hoặc bị lặp.')
        edits.set(key, edit)
    }
    let changed = false
    let lines: T[] = sourceLines.flatMap(line => {
        const edit = edits.get(accountingLineKey(line))
        if (!edit) return [line]
        if (edit.omitted) { changed = true; return [] }
        const qty = new Prisma.Decimal(edit.qty)
        const discountUnitPrice = new Prisma.Decimal(edit.discountUnitPrice)
        if (!qty.isFinite() || qty.lte(0) || !discountUnitPrice.isFinite() || discountUnitPrice.gt(line.unitPrice)) {
            throw new BadRequestException('Số lượng phải lớn hơn 0 và chiết khấu không được vượt đơn giá gốc.')
        }
        const oldDiscountUnitPrice = line.qty.isZero() ? new Prisma.Decimal(0) : line.discountAmount.div(line.qty)
        if (qty.eq(line.qty) && discountUnitPrice.eq(oldDiscountUnitPrice)) return [line]
        changed = true
        const discountAmount = qty.mul(discountUnitPrice).toDecimalPlaces(4)
        const netAmount = qty.mul(line.unitPrice).minus(discountAmount).toDecimalPlaces(4)
        const taxAmount = netAmount.mul(line.taxRate ?? 0).toDecimalPlaces(4)
        return [{ ...line, qty, discountAmount, netAmount, taxAmount, lineTotal: netAmount.plus(taxAmount) }]
    })
    if (!lines.length) throw new BadRequestException('Hóa đơn phải còn ít nhất một dòng hàng.')
    if (changed && requireReason && !source.changeReason?.trim()) throw new BadRequestException('Nhập lý do thay đổi hóa đơn.')
    if (!changed) return { ...draft, changed }
    const sum = (fn: (line: T) => Prisma.Decimal) => lines.reduce((total, line) => total.plus(fn(line)), new Prisma.Decimal(0))
    // Sum the actual persisted line amounts, avoiding a rounding difference between
    // the invoice header and the sum of its lines.
    lines = lines.map(line => {
        const netAmount = line.netAmount.toDecimalPlaces(4), taxAmount = line.taxAmount.toDecimalPlaces(4)
        return { ...line, discountAmount: line.discountAmount.toDecimalPlaces(4), netAmount, taxAmount, lineTotal: netAmount.plus(taxAmount) }
    })
    const subtotal = sum(line => line.netAmount.plus(line.discountAmount))
    const discountTotal = sum(line => line.discountAmount)
    const taxTotal = sum(line => line.taxAmount)
    const grandTotal = subtotal.minus(discountTotal).plus(taxTotal)
    const amounts = [subtotal, discountTotal, taxTotal, grandTotal, ...lines.flatMap(line => [line.discountAmount, line.netAmount, line.taxAmount, line.lineTotal])]
    if (amounts.some(amount => amount.abs().gte('100000000000000000000'))) throw new BadRequestException('Số tiền vượt giới hạn lưu trữ của hóa đơn.')
    return { ...draft, lines, totals: { subtotal, discountTotal, taxTotal, grandTotal }, changed }
}

export function accountingSnapshot(lines: EditableLine[]) {
    return lines.map((line, index) => ({
        key: accountingLineKey({ ...line, sourceLineNo: line.sourceLineNo ?? index + 1 }), description: line.description, uom: line.uom ?? '', qty: line.qty.toString(),
        discountUnitPrice: line.qty.isZero() ? '0' : line.discountAmount.div(line.qty).toString(),
        lineTotal: line.lineTotal.toString(),
    }))
}
