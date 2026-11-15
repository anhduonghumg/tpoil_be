import { resolveCase } from '../workflow-engine'
import { COMMERCIAL_RETAIL_FLOW, commercialRetailCaseFacts, type CommercialRetailCaseRecord } from './commercial-retail.flow'

const d = (s: string) => new Date(s)
const NOW = d('2026-11-13T02:30:00Z')

/** Đơn lẻ mẫu: 30.000 lít × 20.000 đ → 600 triệu. */
function order(over: Partial<CommercialRetailCaseRecord> = {}): CommercialRetailCaseRecord {
    return {
        id: 'po-r1',
        orderNo: 'TL26110003',
        status: 'APPROVED',
        approvedAt: d('2026-11-12T03:00:00Z'),
        createdAt: d('2026-11-12T02:00:00Z'),
        updatedAt: d('2026-11-12T03:00:00Z'),
        supplier: { code: 'PVOIL', name: 'PV Oil' },
        lines: [{ orderedQty: 30_000, unitPrice: 20_000, discountAmount: 0, taxRate: 0, product: { code: 'DO05', name: 'DO' } }],
        supplierInvoices: [],
        termPaymentRequests: [],
        receipts: [],
        ...over,
    } as unknown as CommercialRetailCaseRecord
}
const request = (status: string, amountVnd = 600_000_000, payments: unknown[] = []) => ({
    status,
    amountVnd,
    createdAt: d('2026-11-12T04:00:00Z'),
    approvedAt: null,
    returnedReason: null,
    plan: null,
    payments,
})
const paid = (amountVnd = 600_000_000) => ({ amountVnd, paidAt: d('2026-11-12T08:00:00Z'), createdAt: d('2026-11-12T08:00:00Z'), fundingSource: 'OWN_BANK', reconciliations: [{ reconciledAt: d('2026-11-12T09:00:00Z') }] })
const receipt = (status: string, qty = 30_000) => ({ status, createdAt: d('2026-11-12T05:00:00Z'), stockPostedAt: status === 'CONFIRMED' ? d('2026-11-12T06:00:00Z') : null, updatedAt: d('2026-11-12T06:00:00Z'), lines: [{ actualQty: qty }] })
const invoice = (qty = 30_000) => ({ status: 'POSTED', totalAmount: 600_000_000, postedAt: d('2026-11-12T10:00:00Z'), createdAt: d('2026-11-12T10:00:00Z'), lines: [{ actualQty: qty }] })

function resolve(o: CommercialRetailCaseRecord) {
    const steps = resolveCase(COMMERCIAL_RETAIL_FLOW, commercialRetailCaseFacts(o), { now: NOW, hoursOf: (k) => COMMERCIAL_RETAIL_FLOW.steps.find((s) => s.key === k)!.expectedHours })
    return Object.fromEntries(steps.map((s) => [s.def.key, s]))
}
const open = (r: ReturnType<typeof resolve>) => Object.values(r).filter((s) => s.state === 'OPEN').map((s) => s.def.key).sort()

describe('Luồng mua lẻ: tính việc từ chứng từ', () => {
    it('đơn vừa duyệt: mua hàng đề nghị thanh toán, nhận hóa đơn và đề nghị nhập kho song song', () => {
        expect(open(resolve(order()))).toEqual(['invoice', 'payReq', 'receiptReq'])
    })

    it('phiếu nhập chờ kho duyệt: mở việc của kho; kho duyệt xong thì đóng', () => {
        const r = resolve(order({ receipts: [receipt('DRAFT')] } as any))
        expect(r.stockIn.state).toBe('OPEN')
        expect(r.receiptReq.state).toBe('DONE')
        expect(resolve(order({ receipts: [receipt('CONFIRMED')] } as any)).stockIn.state).toBe('DONE')
    })

    it('đề nghị nhập một phần: mua hàng còn việc, ghi số còn thiếu', () => {
        const r = resolve(order({ receipts: [receipt('CONFIRMED', 10_000)] } as any))
        expect(r.receiptReq.state).toBe('OPEN')
        expect(r.receiptReq.note).toBe('Còn 20.000 chưa đề nghị nhập')
    })

    it('đã chi đủ, có hóa đơn, nhập đủ: hồ sơ hoàn tất', () => {
        const facts = commercialRetailCaseFacts(
            order({ termPaymentRequests: [request('PAID', undefined, [paid()])], supplierInvoices: [invoice()], receipts: [receipt('CONFIRMED')] } as any),
        )
        expect(facts.completed).toBe(true)
    })
})
