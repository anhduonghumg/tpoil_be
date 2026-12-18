import { BadRequestException } from '@nestjs/common'
import { Prisma, type InputInvoice } from '@prisma/client'
import { createHash } from 'node:crypto'
import { fingerprint } from './input-source'
import { tax, type Row } from './misa-input'

const D = Prisma.Decimal
export function reviewHash(inv: InputInvoice) {
    const r = inv.payload as Row
    return createHash('sha256')
        .update(
            JSON.stringify([
                fingerprint(inv),
                r.InvoiceRelateds,
                r.InvConnect?.InvoiceRelateds,
                r.InfoChangeInvoice,
                r.IsInvoiceAdjust,
                r.IsAdjusted,
                r.IsRelativeInvoice,
                r.IsCheckedInvoiceReplace,
                r.IsDeleted,
            ]),
        )
        .digest('hex')
}
export function period(month: string) {
    if (typeof month !== 'string' || !/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) throw new BadRequestException('Chọn tháng hợp lệ.')
    const gte = new Date(month + '-01T00:00:00Z'),
        lt = new Date(gte)
    lt.setUTCMonth(lt.getUTCMonth() + 1)
    return { date: { gte, lt }, time: { gte: new Date(+gte - 25200000), lt: new Date(+lt - 25200000) } }
}
type Entry = { inputId?: string; orderId?: string; kind?: string; title: string; supplier: string; detail: string }
type Coverage = {
    actualQty: Prisma.Decimal
    goodsReceipt: { receiptDate: Date }
    supplierInvoiceLines: { actualQty: Prisma.Decimal | null }[]
}
// Apply receipt-specific invoices first. Distribute only unassigned PO quantities oldest first.
export function gaps<T extends Coverage>(rows: T[], pool: Prisma.Decimal) {
    return [...rows]
        .sort((a, b) => +a.goodsReceipt.receiptDate - +b.goodsReceipt.receiptDate)
        .map((row) => {
            const open = D.max(
                0,
                row.supplierInvoiceLines.reduce((sum, x) => sum.minus(x.actualQty ?? 0), row.actualQty),
            )
            const applied = D.min(open, D.max(0, pool))
            pool = pool.minus(applied)
            return { row, missing: open.minus(applied) }
        })
}
async function missingReceipts(db: Prisma.TransactionClient, legalEntityId: string, time: ReturnType<typeof period>['time']) {
    const scope = {
        status: 'CONFIRMED' as const,
        OR: [{ purchaseOrder: { legalEntityId } }, { purchaseOrderId: null, warehouse: { legalEntityId } }],
    }
    const monthLines = await db.goodsReceiptLine.findMany({
        where: { goodsReceipt: { ...scope, receiptDate: time } },
        select: { purchaseOrderLineId: true },
    })
    const ids = [...new Set(monthLines.flatMap((l) => (l.purchaseOrderLineId ? [l.purchaseOrderLineId] : [])))]
    const lines = await db.goodsReceiptLine.findMany({
        where: {
            goodsReceipt: { ...scope, receiptDate: { lt: time.lt } },
            OR: [{ purchaseOrderLineId: { in: ids } }, { purchaseOrderLineId: null, goodsReceipt: { receiptDate: time } }],
        },
        select: {
            id: true,
            actualQty: true,
            productId: true,
            product: { select: { name: true, uom: true } },
            purchaseOrderLineId: true,
            supplierInvoiceLines: { where: { invoice: { legalEntityId, status: { not: 'VOIDED' } } }, select: { actualQty: true } },
            goodsReceipt: {
                select: {
                    id: true,
                    receiptDate: true,
                    receiptNo: true,
                    supplier: { select: { name: true } },
                    purchaseOrder: { select: { id: true, orderNo: true, bizType: true, orderType: true } },
                    termSupplierInvoice: { select: { qtyActual: true, invoiceNo: true } },
                },
            },
        },
        orderBy: { id: 'asc' },
    })
    const unassigned = await db.supplierInvoiceLine.findMany({
        where: { invoice: { legalEntityId, status: { not: 'VOIDED' } }, purchaseOrderLineId: { in: ids }, receiptLineId: null },
        select: { purchaseOrderLineId: true, actualQty: true, productId: true },
    })
    const pools = new Map<string, Prisma.Decimal>()
    const groups = new Map<string, typeof lines>()
    for (const l of lines) {
        const r = l.goodsReceipt,
            term = r.purchaseOrder?.bizType === 'TERM'
        const key = term ? 'term' + r.id + l.product.uom : l.purchaseOrderLineId ? l.purchaseOrderLineId + l.productId : l.id
        if (term && r.termSupplierInvoice?.invoiceNo?.trim() && l.product.uom === 'LITER') pools.set(key, r.termSupplierInvoice.qtyActual)
        const group = groups.get(key) ?? []
        group.push(l)
        groups.set(key, group)
    }
    const productByLine = new Map(lines.map((l) => [l.purchaseOrderLineId, l.productId]))
    for (const l of unassigned) {
        const key = String(l.purchaseOrderLineId) + (l.productId ?? productByLine.get(l.purchaseOrderLineId))
        pools.set(key, (pools.get(key) ?? new D(0)).plus(l.actualQty ?? 0))
    }
    const entries: Entry[] = []
    for (const [key, rows] of groups) {
        for (const { row, missing } of gaps(rows, pools.get(key) ?? new D(0))) {
            const r = row.goodsReceipt,
                o = r.purchaseOrder
            if (r.receiptDate < time.gte || missing.lte(0)) continue
            entries.push({
                orderId: o?.id,
                kind: o?.bizType === 'TERM' ? 'TERM' : o?.orderType,
                title: [r.receiptNo, o?.orderNo].filter(Boolean).join(' · '),
                supplier: r.supplier.name,
                detail:
                    row.product.name + ' · Thiếu ' + missing.toString() + ' ' + { LITER: 'lít', KG: 'kg', UNIT: 'đơn vị' }[row.product.uom],
            })
        }
    }
    return entries
}
export function invoiceKey(mst: string | null, series: string | null, no: string | null) {
    if (!tax(mst) || !series?.trim() || !no?.trim()) return null
    return JSON.stringify([tax(mst), series.trim().toUpperCase(), no.trim().replace(/^0+(?=\d)/, '')])
}
export async function monthly(db: Prisma.TransactionClient, id: string, month: string, group = 'open', page = 1) {
    const { date, time } = period(month)
    const groups: Record<string, Entry[]> = { open: [], check: [], done: [], draft: [], posted: [], term: [], local: [], missing: [] }
    if (!Object.hasOwn(groups, group) || !Number.isSafeInteger(page) || page < 1) throw new BadRequestException('Bộ lọc không hợp lệ.')
    const { legalEntityId, lastSync, fromDate, environment, active } = await db.inputInvoiceConnection.findUniqueOrThrow({
        where: { id },
        select: { environment: true, active: true, legalEntityId: true, lastSync: true, fromDate: true },
    })
    if (!active || environment !== 'PRODUCTION') throw new BadRequestException('Chỉ đối soát với kết nối Thật đang sử dụng.')
    const [inputs, commercial, terms, missing] = await Promise.all([
        db.inputInvoice.findMany({
            where: { connectionId: id, issued: date },
            include: {
                reviews: { select: { reviewed: true, fingerprint: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 },
                draft: { select: { fingerprint: true, supplierInvoice: { select: { id: true, status: true } } } },
            },
            orderBy: [{ issued: 'asc' }, { id: 'asc' }],
        }),
        db.supplierInvoice.findMany({
            where: { legalEntityId, invoiceDate: date, status: { not: 'VOIDED' } },
            select: {
                id: true,
                invoiceSymbol: true,
                invoiceNo: true,
                totalAmount: true,
                currency: true,
                status: true,
                supplier: { select: { taxCode: true, name: true } },
            },
            orderBy: { id: 'asc' },
        }),
        db.purchaseTermSupplierInvoice.findMany({
            where: { purchaseOrder: { legalEntityId }, invoiceDate: date, invoiceNo: { not: null } },
            select: {
                id: true,
                invoiceSymbol: true,
                invoiceNo: true,
                purchaseOrder: { select: { supplier: { select: { taxCode: true, name: true } } } },
            },
            orderBy: { id: 'asc' },
        }),
        missingReceipts(db, legalEntityId, time),
    ])
    groups.missing = missing
    const locals = [
        ...commercial,
        ...terms.map((t) => ({ ...t, supplier: t.purchaseOrder.supplier, status: 'TERM', totalAmount: null, currency: null })),
    ]
    const byKey = new Map<string, typeof locals>()
    for (const l of locals) {
        const k = invoiceKey(l.supplier.taxCode, l.invoiceSymbol, l.invoiceNo)
        if (k) byKey.set(k, [...(byKey.get(k) ?? []), l])
    }
    const counts = new Map<string, number>()
    for (const inv of inputs) {
        const k = invoiceKey(inv.sellerTax, inv.series, inv.invoiceNo)
        if (k) counts.set(k, (counts.get(k) ?? 0) + 1)
    }
    const seen = new Set<string>()
    let total = new D(0),
        vat = new D(0),
        excluded = 0
    for (const inv of inputs) {
        const k = invoiceKey(inv.sellerTax, inv.series, inv.invoiceNo)
        const matches = k ? (byKey.get(k) ?? []) : []
        const local = matches.length === 1 && k && counts.get(k) === 1 ? matches[0] : undefined
        const entry = {
            inputId: inv.id,
            title: inv.series + ' / ' + inv.invoiceNo,
            supplier: inv.seller,
            detail: inv.total.toString() + ' ' + inv.currency,
        }
        if (inv.status === 'OTHER' && inv.currency === 'VND') {
            total = total.plus(inv.total)
            vat = vat.plus(inv.vat)
        } else excluded++
        const reasons: string[] = []
        if (inv.status !== 'OTHER')
            reasons.push(
                (
                    { CHANGE: 'Điều chỉnh / thay thế / hủy', RISK: 'Rủi ro', BUYER: 'Sai MST mua', DELETED: 'Đã xóa' } as Record<
                        string,
                        string
                    >
                )[inv.status] ?? 'Kiểm tra trạng thái',
            )
        if (inv.draft && inv.draft.fingerprint !== fingerprint(inv)) reasons.push('Nguồn khác bản nháp')
        if (!local && (matches.length || (k && counts.get(k)! > 1))) reasons.push('Trùng định danh')
        if (inv.draft?.supplierInvoice && inv.draft.supplierInvoice.id !== local?.id) reasons.push('Kiểm tra liên kết nội bộ')
        if (local) {
            seen.add(local.id)
            if (local.totalAmount && (!inv.total.eq(local.totalAmount) || inv.currency !== local.currency))
                reasons.push('Nội bộ ' + local.totalAmount.toString() + ' ' + local.currency)
        }
        if (reasons.length) {
            const last = inv.reviews[0]
            const reviewed = last?.reviewed && last.fingerprint === reviewHash(inv) && inv.status !== 'OTHER' && reasons.length === 1
            groups[reviewed ? 'done' : 'check'].push({ ...entry, detail: reasons.join(' · ') + ' · ' + entry.detail })
        } else if (local) groups[local.status.toLowerCase()].push(entry)
        else if (inv.draft) groups.term.push({ ...entry, detail: 'Chờ đối chiếu TERM · ' + entry.detail })
        else groups.open.push(entry)
    }
    for (const l of locals)
        if (!seen.has(l.id))
            groups.local.push({
                title: [l.invoiceSymbol, l.invoiceNo].filter(Boolean).join(' / '),
                supplier: l.supplier.name,
                detail: 'Chưa khớp duy nhất trong tháng · ' + l.status,
            })
    return {
        lastSync,
        fromDate,
        total: total.toString(),
        vat: vat.toString(),
        excluded,
        count: inputs.length,
        counts: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])),
        rows: groups[group].slice((page - 1) * 20, page * 20),
    }
}
