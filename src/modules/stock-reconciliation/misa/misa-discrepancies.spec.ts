import type { MisaLedgerRow } from './misa-ledger.parser'
import { buildDiscrepancies, countDiscrepancies } from './misa-discrepancies'
import { reconcileMisa, type SystemInvoiceLine, type SystemMove } from './misa-reconciliation.logic'
import type { CardProduct, CardRow, CardSummary } from './misa-reconciliation.service'

let rowNo = 10
const misa = (patch: Partial<MisaLedgerRow>): MisaLedgerRow => ({
    rowNo: rowNo++, kind: 'SALE', date: '2026-10-01', docNo: `XK${rowNo}`, invoiceNo: '', description: '', productCode: 'E10',
    productName: 'Xăng E10 RON 95 Mức 3', uom: 'Lít', unitPrice: 0, inQty: 0, inValue: 0, outQty: 0, outValue: 0, docType: '',
    objectCode: '', objectName: '', orderCode: '', plate: '', driver: '', ...patch,
})
let moveNo = 0
const move = (patch: Partial<SystemMove>): SystemMove => ({
    key: `m${++moveNo}`, cardKey: 'anph:kns', date: '2026-10-01', at: moveNo, kind: 'DELIVERY', productId: 'p-e10', inQty: 0, outQty: 0,
    docNo: `PX${moveNo}`, orderNo: `BH2610000${moveNo}`, plate: '36H-06099', driver: 'Nguyễn Văn A', partnerCode: '', partnerName: 'Khách',
    orderKind: 'SINGLE', invoices: [], supplierInvoiceNos: [], supplierTaxCode: '', cardSupplierCode: 'M.ANPH', warehouseName: 'Nghi Sơn', ...patch,
})
const invoiceLine = (patch: Partial<SystemInvoiceLine>): SystemInvoiceLine => ({
    no: '00014005', serial: '1C26TPL', date: '2026-10-01', status: 'ISSUED', customerCode: 'B.X', customerName: 'Khách X',
    productId: 'p-e10', qty: 0, amount: 0, ...patch,
})

/** Dựng thẻ tối giản từ kết quả ghép (như service làm), rồi gom chỗ lệch. */
function check(ledger: MisaLedgerRow[], moves: SystemMove[], invoiceLines: SystemInvoiceLine[] = []) {
    const out = reconcileMisa({ ledger, moves, invoiceLines, hasLedger: true, productOf: (code) => (code === 'E10' ? 'p-e10' : null), productName: () => 'Xăng E10' })
    const byCard = new Map<string, CardRow[]>()
    for (const item of moves) {
        const result = out.results.get(item.key)!
        const rows = byCard.get(item.cardKey) ?? []
        rows.push({
            key: item.key, date: item.date, direction: item.inQty ? 'IN' : 'OUT', kind: item.kind, kindLabel: item.kind, inQty: item.inQty, outQty: item.outQty,
            balance: 0, plate: item.plate, driver: item.driver, partnerCode: '', partnerName: item.partnerName, docNo: item.docNo, orderNo: item.orderNo,
            takeMode: '', status: result.status, note: result.note, invoiceNos: result.invoiceNos, customerName: result.customerName, purchase: result.purchase,
            systemQty: result.systemQty ?? null, misaQty: result.misaQty ?? null, invoiceKeys: result.invoiceKeys ?? [],
        })
        byCard.set(item.cardKey, rows)
    }
    const cards = [...byCard.entries()].map(([key, rows]) => ({
        summary: {
            key, supplier: { id: key, code: key === 'anph:kns' ? 'M.ANPH' : 'M.HAILINH', name: '' }, warehouse: { id: 'w', code: 'W', name: 'Nghi Sơn' },
            rowCount: rows.length, statusCounts: {}, products: [],
        } satisfies CardSummary,
        products: [{ product: { id: 'p-e10', code: 'E10', name: 'Xăng E10' }, opening: 0, inQty: 0, outQty: 0, closing: 0, rows }] satisfies CardProduct[],
    }))
    return buildDiscrepancies({ cards, invoiceChecks: out.invoiceChecks, unmatched: out.unmatched, productNameOfMisa: () => 'Xăng E10' })
}

describe('buildDiscrepancies – lệch ở đâu', () => {
    it('khớp hết thì không có cảnh báo', () => {
        const trip = move({ outQty: 100, invoices: [{ no: '14005', status: 'ISSUED' }] })
        expect(check([misa({ invoiceNo: '00014005', outQty: 100 })], [trip], [invoiceLine({ no: '14005', qty: 100 })])).toEqual([])
    })

    it('HĐ gom 2 chuyến ở 2 thẻ bị lệch: kê một lần theo HĐ, ghi đủ hai thẻ, hai đơn, số hai bên và chênh', () => {
        const a = move({ outQty: 6000, invoices: [{ no: '00014011', status: 'ISSUED' }] })
        const b = move({ outQty: 4895, cardKey: 'hl:kns', invoices: [{ no: '00014011', status: 'ISSUED' }] })
        const list = check([misa({ invoiceNo: '00014011', outQty: 10000, objectName: 'CTY Y' })], [a, b], [invoiceLine({ no: '00014011', qty: 10895 })])
        expect(list).toHaveLength(1)
        expect(list[0]).toMatchObject({
            kind: 'QTY_VARIANCE', where: 'M.ANPH × Kho Nghi Sơn; M.HAILINH × Kho Nghi Sơn', cardKeys: ['anph:kns', 'hl:kns'],
            systemQty: 10895, misaQty: 10000, diff: 895,
        })
        expect(list[0].docs).toBe(`HĐ 00014011 · Đơn ${a.orderNo}, ${b.orderNo}`)
    })

    it('chưa xuất HĐ, phiếu nhập chưa lên MISA, dòng MISA lạ: mỗi chỗ một dòng, lệch SL lên đầu', () => {
        const noInvoice = move({ outQty: 100 })
        const receipt = move({ kind: 'RECEIPT', inQty: 5000, orderNo: 'TM2610001ANPH' })
        const transfer = move({ outQty: 300, orderNo: 'B261000001CH6' })
        const list = check(
            [
                misa({ kind: 'TRANSFER', orderCode: 'B261000001CH6', outQty: 280 }),
                misa({ kind: 'OTHER_OUT', outQty: 12, description: 'hao hụt kho khác' }),
            ],
            [noInvoice, receipt, transfer],
        )
        expect(list.map((item) => item.kind)).toEqual(['QTY_VARIANCE', 'MISA_ONLY', 'NOT_IN_MISA', 'NO_INVOICE'])
        expect(list[0]).toMatchObject({ where: 'M.ANPH × Kho Nghi Sơn', systemQty: 300, misaQty: 280, diff: 20 })
        expect(list[1].where).toMatch(/^Sổ MISA dòng \d+$/)
        expect(list[2]).toMatchObject({ systemQty: 5000, misaQty: null, diff: 5000 })
        expect(list[2].docs).toContain('Đơn TM2610001ANPH')
        expect(list[3].docs).toContain('36H-06099 – Nguyễn Văn A')
        expect(countDiscrepancies(list)).toEqual({ QTY_VARIANCE: 1, MISA_ONLY: 1, NOT_IN_MISA: 1, NO_INVOICE: 1 })
    })

    it('HĐ chỉ có trên MISA: báo ở sổ MISA, không gắn thẻ nào', () => {
        const list = check([misa({ invoiceNo: '00015000', outQty: 300, objectName: 'Khách xuất tay' })], [])
        expect(list).toEqual([expect.objectContaining({ kind: 'MISA_ONLY', cardKeys: [], misaQty: 300, diff: -300, docs: 'HĐ 00015000' })])
    })
})
