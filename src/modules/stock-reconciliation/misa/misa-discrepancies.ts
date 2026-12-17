import type { InvoiceCheck, UnmatchedMisa } from './misa-reconciliation.logic'
import type { CardProduct, CardSummary } from './misa-reconciliation.service'

export type DiscrepancyKind = 'QTY_VARIANCE' | 'MISA_ONLY' | 'NOT_IN_MISA' | 'NO_INVOICE'

/** Một chỗ lệch giữa hệ thống và MISA, kèm lệch ở đâu (thẻ NCC × kho / dòng sổ MISA) và chứng từ nào. */
export type Discrepancy = {
    key: string
    kind: DiscrepancyKind
    kindLabel: string
    /** "M.ANPH × Kho Hải Linh HP", "Sổ MISA dòng 120"… */
    where: string
    /** Các thẻ NCC × kho dính chỗ lệch này (để mở thẻ / lọc theo thẻ). */
    cardKeys: string[]
    productName: string
    date: string
    /** Đơn / HĐ / phiếu liên quan. */
    docs: string
    systemQty: number | null
    misaQty: number | null
    /** Hệ thống − MISA. */
    diff: number | null
    note: string
}

export const DISCREPANCY_LABEL: Record<DiscrepancyKind, string> = {
    QTY_VARIANCE: 'Lệch số lượng',
    MISA_ONLY: 'Có trên MISA, hệ thống không có',
    NOT_IN_MISA: 'Có trên hệ thống, MISA chưa ghi',
    NO_INVOICE: 'Đã xuất kho, chưa xuất HĐ',
}
const ORDER: Record<DiscrepancyKind, number> = { QTY_VARIANCE: 0, MISA_ONLY: 1, NOT_IN_MISA: 2, NO_INVOICE: 3 }
const ROW_KIND: Partial<Record<string, DiscrepancyKind>> = { VARIANCE: 'QTY_VARIANCE', NOT_IN_MISA: 'NOT_IN_MISA', NO_INVOICE: 'NO_INVOICE' }
const INVOICE_KIND: Partial<Record<InvoiceCheck['status'], DiscrepancyKind>> = { VARIANCE: 'QTY_VARIANCE', MISA_ONLY: 'MISA_ONLY', SYSTEM_ONLY: 'NOT_IN_MISA' }

const warehouseLabel = (name: string) => (/^kho\s/i.test(name.trim()) ? name.trim() : `Kho ${name.trim()}`)
export const cardWhere = (summary: CardSummary) => `${summary.supplier.code || summary.supplier.name} × ${warehouseLabel(summary.warehouse.name)}`
const diffOf = (systemQty: number | null, misaQty: number | null) =>
    systemQty == null && misaQty == null ? null : Math.round(((systemQty ?? 0) - (misaQty ?? 0)) * 1000) / 1000
const joinDocs = (parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' · ')

/**
 * Gom mọi chỗ lệch của tháng thành một danh sách:
 * - Lệch theo hóa đơn (một HĐ có thể gồm nhiều chuyến / nhiều thẻ) kê một lần theo HĐ × mặt hàng, ghi đủ các thẻ và đơn dính vào.
 * - Lệch theo chuyến không qua HĐ (nhập mua, chuyển kho nội bộ, hao hụt, chưa xuất HĐ) kê theo từng dòng thẻ.
 * - Dòng sổ MISA không ghép được với chứng từ nào của hệ thống.
 */
export function buildDiscrepancies(input: {
    cards: Array<{ summary: CardSummary; products: CardProduct[] }>
    invoiceChecks: InvoiceCheck[]
    unmatched: UnmatchedMisa[]
    /** Tên hàng của hệ thống theo mã hàng MISA (đã ghép). */
    productNameOfMisa: (misaCode: string) => string | null
}): Discrepancy[] {
    const list: Discrepancy[] = []
    const checkByKey = new Map(input.invoiceChecks.map((check) => [check.key, check]))
    const invoicePlaces = new Map<string, { cards: Map<string, string>; orders: Set<string> }>()

    for (const card of input.cards) {
        const where = cardWhere(card.summary)
        for (const item of card.products) {
            for (const row of item.rows) {
                const kind = ROW_KIND[row.status]
                if (!kind) continue
                const viaInvoice = (row.invoiceKeys ?? []).filter((key) => {
                    const check = checkByKey.get(key)
                    return check && check.status !== 'MATCHED'
                })
                if (viaInvoice.length) {
                    for (const key of viaInvoice) {
                        const place = invoicePlaces.get(key) ?? { cards: new Map<string, string>(), orders: new Set<string>() }
                        place.cards.set(card.summary.key, where)
                        if (row.orderNo) place.orders.add(row.orderNo)
                        invoicePlaces.set(key, place)
                    }
                    continue
                }
                const systemQty = row.systemQty ?? (row.inQty - row.outQty ? Math.abs(row.inQty - row.outQty) : null)
                const misaQty = row.misaQty ?? null
                list.push({
                    key: `row:${row.key}`,
                    kind,
                    kindLabel: DISCREPANCY_LABEL[kind],
                    where,
                    cardKeys: [card.summary.key],
                    productName: item.product.name,
                    date: row.date,
                    docs: joinDocs([
                        row.orderNo && `Đơn ${row.orderNo}`,
                        row.invoiceNos.length > 0 && `HĐ ${row.invoiceNos.join(', ')}`,
                        row.docNo && row.docNo !== row.orderNo && `Phiếu ${row.docNo}`,
                        (row.plate || row.driver) && [row.plate, row.driver].filter(Boolean).join(' – '),
                    ]),
                    systemQty,
                    misaQty,
                    diff: diffOf(systemQty, misaQty),
                    note: [row.kindLabel, row.customerName || row.partnerName, row.note].filter(Boolean).join(' · '),
                })
            }
        }
    }

    for (const check of input.invoiceChecks) {
        const kind = INVOICE_KIND[check.status]
        if (!kind) continue
        const place = invoicePlaces.get(check.key)
        const cards = place ? [...place.cards.entries()] : []
        list.push({
            key: `invoice:${check.key}`,
            kind,
            kindLabel: DISCREPANCY_LABEL[kind],
            where: cards.length
                ? cards.map(([, label]) => label).join('; ')
                : check.status === 'MISA_ONLY' ? 'Sổ MISA (không có chuyến nào trên hệ thống)' : 'Hóa đơn hệ thống (chuyến không thuộc tháng này)',
            cardKeys: cards.map(([key]) => key),
            productName: check.productName,
            date: check.date,
            docs: joinDocs([`HĐ ${check.invoiceNo}`, !!place?.orders.size && `Đơn ${[...place.orders].join(', ')}`]),
            systemQty: check.systemQty,
            misaQty: check.misaQty,
            diff: diffOf(check.systemQty, check.misaQty),
            note: [check.customer, check.note].filter(Boolean).join(' · '),
        })
    }

    for (const row of input.unmatched) {
        list.push({
            key: `misa:${row.rowNo}`,
            kind: 'MISA_ONLY',
            kindLabel: DISCREPANCY_LABEL.MISA_ONLY,
            where: `Sổ MISA dòng ${row.rowNo}`,
            cardKeys: [],
            productName: input.productNameOfMisa(row.productCode) || row.productName,
            date: row.date,
            docs: joinDocs([row.docNo && `CT ${row.docNo}`, row.invoiceNo && `HĐ ${row.invoiceNo}`]),
            systemQty: null,
            misaQty: row.qty,
            diff: diffOf(null, row.qty),
            note: [row.objectName, row.reason].filter(Boolean).join(' · '),
        })
    }

    return list.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || a.where.localeCompare(b.where, 'vi') || a.date.localeCompare(b.date))
}

export const countDiscrepancies = (list: Discrepancy[]) =>
    list.reduce<Partial<Record<DiscrepancyKind, number>>>((counts, item) => {
        counts[item.kind] = (counts[item.kind] ?? 0) + 1
        return counts
    }, {})
