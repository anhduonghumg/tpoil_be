import { Prisma, type InputInvoice } from '@prisma/client'
import type { PrismaService } from 'src/infra/prisma/prisma.service'
import { tax, type Row } from './misa-input'

const D = Prisma.Decimal
export const normalized = (value: unknown) =>
    typeof value === 'string'
        ? value
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .toLowerCase()
              .replace(/đ/g, 'd')
              .replace(/(\d),(?=\d)/g, '$1.')
              .replace(/\s+/g, ' ')
              .trim()
        : ''
export const units: Record<string, string> = {
    lit: 'LITER',
    l: 'LITER',
    liter: 'LITER',
    kg: 'KG',
    kilogram: 'KG',
    cai: 'UNIT',
    chiec: 'UNIT',
}
const amount = (v: unknown) => (/^-?\d+(\.\d+)?$/.test(String(v)) ? new D(String(v)) : null)
export const orderSelect = {
    id: true,
    orderNo: true,
    bizType: true,
    orderType: true,
    orderDate: true,
    termSupplierInvoices: { select: { goodsReceiptId: true, qtyActual: true } },
    lines: {
        select: {
            id: true,
            productId: true,
            receivingWarehouseId: true,
            orderedQty: true,
            unitPrice: true,
            taxRate: true,
            discountAmount: true,
            product: { select: { code: true, name: true, nameMisa: true, uom: true } },
            supplierInvoiceLines: { where: { invoice: { status: { not: 'VOIDED' } } }, select: { actualQty: true } },
            receiptLines: { where: { goodsReceipt: { status: 'CONFIRMED' } }, select: { actualQty: true, goodsReceiptId: true } },
            receivingWarehouse: { select: { name: true } },
            plannedReceivingArea: { select: { name: true } },
        },
    },
} satisfies Prisma.PurchaseOrderSelect
type Order = Prisma.PurchaseOrderGetPayload<{ select: typeof orderSelect }>
type Header = Pick<Order, 'id' | 'orderNo' | 'orderType' | 'bizType' | 'orderDate'>
function header(o: Header) {
    return { id: o.id, orderNo: o.orderNo, kind: o.bizType === 'TERM' ? 'TERM' : o.orderType, date: o.orderDate }
}
const total = (a: { actualQty: Prisma.Decimal | null }[]) => a.reduce((sum, l) => sum.plus(l.actualQty ?? 0), new D(0))
export const itemKey = (name: unknown, unit: unknown) => JSON.stringify([normalized(name), units[normalized(unit)]])
export async function aliases(db: Prisma.TransactionClient, legalEntityId: string, sellerTax: string, includeInactive = false) {
    const rows = await db.inputProductAlias.findMany({
        where: { legalEntityId, sellerTax },
        select: { itemName: true, unit: true, productId: true, product: { select: { status: true } } },
    })
    return new Map(
        rows.map((x) => [
            JSON.stringify([x.itemName, x.unit]),
            includeInactive || x.product.status === 'ACTIVE' ? x.productId : 'inactive',
        ]),
    )
}
export function compareOrder(
    o: Order,
    items: Row[],
    invoice: Pick<InputInvoice, 'net' | 'vat' | 'total'>,
    mappings = new Map<string, string>(),
) {
    const term = o.bizType === 'TERM'
    let partial = false
    let exceedsOrder = false
    const used = new Set<number>()
    const notes = new Set<string>()
    let expectedNet = new D(0),
        expectedVat = new D(0)
    const lines = items
        .map((item) => {
            const name = normalized(item.ItemName)
            const mapped = mappings.get(itemKey(item.ItemName, item.UnitName))
            const matches = o.lines.filter((l) =>
                mapped
                    ? mapped === l.productId
                    : name && [l.product.name, l.product.nameMisa, l.product.code].some((x) => normalized(x) === name),
            )
            if (!matches.length) return null
            if (matches.length > 1) {
                notes.add('Cùng mặt hàng ở nhiều dòng hoặc kho, cần chọn thủ công.')
                return null
            }
            const l = matches[0]
            const idx = o.lines.indexOf(l)
            if (used.has(idx)) {
                notes.add('Mặt hàng lặp trên hóa đơn, cần phân bổ lại.')
                return null
            }
            used.add(idx)
            if (units[normalized(item.UnitName)] !== l.product.uom) {
                notes.add('Chưa xác nhận được đơn vị tính.')
                return null
            }
            const qty = amount(item.Quantity)
            if (!qty || qty.lte(0)) {
                notes.add('Kiểm tra số lượng hóa đơn.')
                return null
            }
            const received = total(l.receiptLines)
            const consumed = term ? o.termSupplierInvoices.reduce((n, x) => n.plus(x.qtyActual), new D(0)) : total(l.supplierInvoiceLines)
            const remaining = term && o.lines.length > 1 ? null : l.orderedQty.minus(consumed)
            if (remaining?.lte(0)) return null
            if (remaining && qty.gt(remaining)) exceedsOrder = true
            if (remaining && qty.lt(remaining)) partial = true
            if (remaining && !qty.eq(remaining))
                notes.add(qty.gt(remaining) ? 'Số lượng vượt phần còn lại.' : 'Hóa đơn cho một phần đơn mua.')
            if (term) {
                notes.add('TERM cần đối chiếu phiếu giao nhận và giá tạm tính riêng.')
                const open = l.receiptLines.filter(
                    (r) => !o.termSupplierInvoices.some((i) => i.goodsReceiptId === r.goodsReceiptId) && r.actualQty.eq(qty),
                )
                if (open.length !== 1) notes.add('Chưa xác định duy nhất phiếu giao nhận theo lít thực tế.')
            } else {
                const price = amount(item.UnitPrice),
                    rate = amount(item.VatRate),
                    discount = amount(item.DiscountAmount ?? 0)
                if (!l.unitPrice || !price?.eq(l.unitPrice)) notes.add('Kiểm tra đơn giá.')
                if (!discount?.eq(l.discountAmount.mul(qty))) notes.add('Kiểm tra chiết khấu.')
                if (l.taxRate === null || !rate?.eq(l.taxRate)) notes.add('Kiểm tra thuế suất.')
                if (l.unitPrice && l.taxRate !== null) {
                    const net = l.unitPrice.minus(l.discountAmount).mul(qty)
                    const vat = net.mul(l.taxRate).div(100)
                    expectedNet = expectedNet.plus(net)
                    expectedVat = expectedVat.plus(vat)
                    if (!amount(item.AmountWithoutVat)?.eq(net) || !amount(item.VatAmount)?.eq(vat))
                        notes.add('Kiểm tra thành tiền và VAT theo dòng.')
                }
                if (received.gt(0) && received.lt(consumed.plus(qty))) notes.add('Lượng đã nhận thấp hơn lượng đã xuất hóa đơn.')
            }
            return {
                lineId: l.id,
                name: l.product.name,
                location: l.receivingWarehouse?.name ?? l.plannedReceivingArea?.name,
                qty: qty.toString(),
                unit: item.UnitName,
                remaining: remaining?.toString() ?? null,
                received: received.toString(),
                unitPrice: term ? null : l.unitPrice?.toString(),
                invoicePrice: item.UnitPrice,
            }
        })
        .filter((x) => x !== null)
    if (!lines.length && !used.size && !notes.size) return null
    if (lines.length !== items.length) notes.add('Chưa khớp toàn bộ dòng hàng.')
    if (!term && (!invoice.net.eq(expectedNet) || !invoice.vat.eq(expectedVat) || !invoice.total.eq(expectedNet.plus(expectedVat))))
        notes.add('Tổng trước thuế, VAT hoặc tổng thanh toán chưa khớp.')
    return {
        ...header(o),
        lines,
        notes: [...notes],
        exact: !notes.size && lines.length > 0,
        canDraft: !exceedsOrder && lines.length === items.length && lines.length > 0 && (term || notes.size === (partial ? 1 : 0)),
    }
}

export async function suggestions(db: PrismaService, id: string) {
    const inv = await db.inputInvoice.findUniqueOrThrow({
        where: { id },
        include: {
            draft: {
                select: {
                    order: { select: { id: true, orderNo: true, bizType: true, orderType: true, orderDate: true } },
                    supplierInvoice: { select: { status: true } },
                },
            },
            connection: { select: { environment: true, active: true, legalEntityId: true, taxCode: true } },
        },
    })
    const stop = (message: string) => ({ message, candidates: [] })
    if (inv.connection.environment !== 'PRODUCTION' || !inv.connection.active) return stop('Chỉ ghép đơn với kết nối Thật đang sử dụng.')
    if (tax(inv.buyerTax) !== tax(inv.connection.taxCode) || ['BUYER', 'DELETED', 'RISK'].includes(inv.status))
        return stop('Kiểm tra pháp nhân hoặc cảnh báo nguồn trước khi đối soát.')
    if (inv.draft)
        return {
            message: inv.draft.supplierInvoice ? 'Đã liên kết hóa đơn trong hồ sơ đơn mua.' : 'Đã lưu bản chờ kiểm tra TERM.',
            candidates: [{ ...header(inv.draft.order), lines: [], notes: [], exact: false, canDraft: false }],
        }
    const mst = tax(inv.sellerTax)
    if (!/^\d{10}(\d{3})?$/.test(mst)) return stop('Hóa đơn thiếu MST nhà cung cấp hợp lệ.')
    const suppliers = await db.party.findMany({
        where: {
            taxCode: { in: [mst, inv.sellerTax, ...(mst.length === 13 ? [mst.slice(0, 10) + '-' + mst.slice(10)] : [])] },
            roles: { some: { role: 'SUPPLIER', validTo: null } },
        },
        select: { id: true },
        take: 2,
    })
    if (suppliers.length !== 1)
        return stop(
            suppliers.length
                ? 'Nhiều nhà cung cấp có cùng MST. Cần xác nhận lại danh mục.'
                : 'Chưa có nhà cung cấp đang hoạt động khớp MST.',
        )
    const base = { legalEntityId: inv.connection.legalEntityId, supplierCustomerId: suppliers[0].id }
    if (!inv.invoiceNo || !inv.series) return stop('Thiếu số hoặc ký hiệu hóa đơn để kiểm tra trùng.')
    const no = inv.invoiceNo.trim()
    const variants = /^\d{1,12}$/.test(no) ? Array.from({ length: 12 }, (_, i) => no.replace(/^0+(?=\d)/, '').padStart(i + 1, '0')) : [no]
    const identity = { invoiceSymbol: { equals: inv.series.trim(), mode: 'insensitive' as const }, invoiceNo: { in: variants } }
    const existing = await db.purchaseOrder.findMany({
        where: { ...base, OR: [{ supplierInvoices: { some: identity } }, { termSupplierInvoices: { some: identity } }] },
        select: { id: true, orderNo: true, orderType: true, bizType: true, orderDate: true },
    })
    if (existing.length)
        return {
            message: 'Đã có chứng từ cùng số và ký hiệu. Kiểm tra đơn đã ghi nhận trước khi xử lý.',
            candidates: existing.map((o) => ({ ...header(o), notes: [], lines: [], exact: false })),
        }
    if (await db.supplierInvoice.findFirst({ where: { ...base, ...identity }, select: { id: true } }))
        return stop('Đã có hóa đơn cùng số và ký hiệu trong TPOIL.')
    if (inv.status === 'CHANGE') return stop('Hóa đơn có thay đổi. Kiểm tra chứng từ liên quan trước khi ghép đơn.')
    const items = (inv.payload as Row).Items
    if (!Array.isArray(items) || !items.length) return stop('Chưa có dòng hàng để so sánh.')
    const day = 86400000
    const orders = await db.purchaseOrder.findMany({
        where: {
            ...base,
            currency: inv.currency,
            status: { in: ['APPROVED', 'IN_PROGRESS', 'COMPLETED'] },
            orderDate: { gte: new Date(+inv.issued - 90 * day - 7 * 3600000), lt: new Date(+inv.issued + 17 * 3600000) },
        },
        select: orderSelect,
        orderBy: [{ orderDate: 'desc' }, { id: 'asc' }],
        take: 101,
    })
    const mappings = await aliases(db, base.legalEntityId, mst)
    const list = orders
        .slice(0, 100)
        .map((o) => compareOrder(o, items as Row[], inv, mappings))
        .filter((x) => x !== null)
    list.sort((a, b) => Number(b.exact) - Number(a.exact) || b.lines.length - a.lines.length || a.notes.length - b.notes.length)
    const matched = list.filter((x) => x.exact).length
    const message =
        orders.length > 100
            ? 'Chỉ xét 100 đơn gần nhất trong 90 ngày. Cần kiểm tra thêm.'
            : matched > 1
              ? 'Có nhiều đơn khớp. Cần xác nhận đơn và kho giao.'
              : matched === 1
                ? 'Một đơn khớp số lượng và số tiền trong phạm vi tìm kiếm.'
                : list.length
                  ? 'Có đơn cùng mặt hàng. Kiểm tra chênh lệch trước khi ghép.'
                  : 'Chưa tìm được đơn phù hợp trong 90 ngày trước ngày hóa đơn.'
    return { message, candidates: list.slice(0, 5) }
}
