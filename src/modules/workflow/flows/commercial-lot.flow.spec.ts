import { resolveCase } from '../workflow-engine'
import { COMMERCIAL_LOT_FLOW, commercialLotCaseFacts, type CommercialLotCaseRecord } from './commercial-lot.flow'

const d = (s: string) => new Date(s)
const NOW = d('2026-11-13T02:30:00Z')

/** Đơn lô mẫu: 1.000.000 lít × 24.230 đ, chiết khấu 100 đ/lít → 24,13 tỷ. */
function order(over: Partial<CommercialLotCaseRecord> = {}, position = { invoicedQty: 0, withdrawnQty: 0 }): CommercialLotCaseRecord {
    return {
        id: 'po-1',
        orderNo: 'TM26110002ANHPHATPETRO',
        status: 'APPROVED',
        approvedAt: d('2026-11-09T03:00:00Z'),
        createdAt: d('2026-11-09T02:00:00Z'),
        updatedAt: d('2026-11-09T03:00:00Z'),
        supplier: { code: 'ANHPHAT', name: 'Anh Phát' },
        lines: [{ orderedQty: 1_000_000, unitPrice: 24_230, discountAmount: 100, taxRate: 0, product: { code: 'E10III', name: 'E10' }, commercialLotPosition: position }],
        supplierInvoices: [],
        termPaymentRequests: [],
        commercialLotWithdrawals: [],
        ...over,
    } as unknown as CommercialLotCaseRecord
}

const request = (status: string, amountVnd = 24_130_000_000, extra: Record<string, unknown> = {}) => ({
    status,
    amountVnd,
    createdAt: d('2026-11-10T02:00:00Z'),
    approvedAt: null,
    returnedReason: null,
    plan: null,
    payments: [],
    ...extra,
})
const payment = (amountVnd: number, matched = false) => ({
    amountVnd,
    paidAt: d('2026-11-11T00:00:00Z'),
    createdAt: d('2026-11-11T02:00:00Z'),
    fundingSource: 'OWN_BANK',
    reconciliations: matched ? [{ reconciledAt: d('2026-11-11T05:00:00Z') }] : [],
})
const postedInvoice = (totalAmount = 24_130_000_000) => ({ status: 'POSTED', totalAmount, postedAt: d('2026-11-12T02:00:00Z'), createdAt: d('2026-11-12T01:00:00Z') })

function resolve(o: CommercialLotCaseRecord) {
    const facts = commercialLotCaseFacts(o)
    const steps = resolveCase(COMMERCIAL_LOT_FLOW, facts, { now: NOW, hoursOf: (k) => COMMERCIAL_LOT_FLOW.steps.find((s) => s.key === k)!.expectedHours })
    return Object.fromEntries(steps.map((s) => [s.def.key, s]))
}
const open = (r: ReturnType<typeof resolve>) => Object.values(r).filter((s) => s.state === 'OPEN').map((s) => s.def.key).sort()

describe('Luồng mua lô: tính việc từ chứng từ', () => {
    it('đơn nháp: chỉ có việc duyệt đơn', () => {
        const r = resolve(order({ status: 'DRAFT', approvedAt: null } as any))
        expect(open(r)).toEqual(['approve'])
        expect(r.payReq.state).toBe('BLOCKED')
    })

    it('đơn vừa duyệt: Mua hàng lập đề nghị thanh toán và nhận hóa đơn song song (thanh toán không chờ hóa đơn)', () => {
        const r = resolve(order())
        expect(open(r)).toEqual(['invoice', 'payReq'])
        expect(r.withdraw.state).toBe('BLOCKED')
        expect(r.withdrawConfirm.state).toBe('SKIPPED')
    })

    it('đề nghị gửi đi: tới lượt ngân hàng lập kế hoạch, rồi giám đốc duyệt, rồi ngân hàng chi', () => {
        expect(open(resolve(order({ termPaymentRequests: [request('PENDING_BANK_PLAN')] } as any)))).toEqual(['bankPlan', 'invoice'])
        expect(open(resolve(order({ termPaymentRequests: [request('PENDING_DIRECTOR_APPROVAL')] } as any)))).toEqual(['directorApprove', 'invoice'])
        expect(open(resolve(order({ termPaymentRequests: [request('APPROVED')] } as any)))).toEqual(['invoice', 'pay'])
    })

    it('ngân hàng trả lại: việc quay về mua hàng kèm lý do', () => {
        const r = resolve(order({ termPaymentRequests: [request('BANK_RETURNED', undefined, { returnedReason: 'Sai tài khoản' })] } as any))
        expect(r.payReq.state).toBe('OPEN')
        expect(r.payReq.note).toBe('Ngân hàng trả lại: Sai tài khoản')
    })

    it('đã chi đủ, chưa khớp sao kê, chưa có hóa đơn: ngân hàng khớp sao kê, mua hàng chờ hóa đơn', () => {
        const r = resolve(order({ termPaymentRequests: [request('PAID', undefined, { payments: [payment(24_130_000_000)] })] } as any))
        expect(open(r)).toEqual(['invoice', 'match'])
        expect(r.withdraw.waitingOn).toEqual(['invoice'])
    })

    it('đã trả đủ và có hóa đơn: tới lượt lập phiếu rút; phiếu nháp thì kho xác nhận', () => {
        const paid = { termPaymentRequests: [request('PAID', undefined, { payments: [payment(24_130_000_000, true)] })], supplierInvoices: [postedInvoice()] }
        expect(open(resolve(order(paid as any, { invoicedQty: 1_000_000, withdrawnQty: 0 })))).toEqual(['withdraw'])

        const withDraft = { ...paid, commercialLotWithdrawals: [{ status: 'DRAFT', createdAt: NOW, confirmedAt: null, lines: [{ actualQty: 400_000 }] }] }
        const r = resolve(order(withDraft as any, { invoicedQty: 1_000_000, withdrawnQty: 0 }))
        expect(open(r)).toEqual(['withdraw', 'withdrawConfirm'])
        expect(r.withdraw.note).toBe('Còn rút 600.000')
    })

    it('hóa đơn lớn hơn đơn, các đợt đã chi hết: mua hàng lập thêm đề nghị phần chênh', () => {
        const r = resolve(
            order(
                {
                    termPaymentRequests: [request('PAID', undefined, { payments: [payment(24_130_000_000, true)] })],
                    supplierInvoices: [postedInvoice(24_230_000_000)],
                } as any,
                { invoicedQty: 1_000_000, withdrawnQty: 0 },
            ),
        )
        expect(r.payReq.state).toBe('OPEN')
        expect(r.payReq.note).toBe('Còn 100.000.000 đ chưa đề nghị')
        expect(r.withdraw.state).toBe('BLOCKED')
    })

    it('đơn hoàn tất / đã hủy được đánh dấu đóng', () => {
        expect(commercialLotCaseFacts(order({ status: 'COMPLETED' } as any)).completed).toBe(true)
        expect(commercialLotCaseFacts(order({ status: 'CANCELLED' } as any)).cancelled).toBe(true)
    })
})
