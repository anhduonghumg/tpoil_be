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
        expect(r.withdraw.state).toBe('SKIPPED')
        expect(r.withdrawConfirm.state).toBe('SKIPPED')
    })

    it('đề nghị gửi đi: ngân hàng chi được ngay, song song phải lập kế hoạch để giám đốc duyệt (kế hoạch không chặn chi)', () => {
        // Chưa có kế hoạch: ngân hàng vừa có việc lập kế hoạch vừa có việc chi.
        expect(open(resolve(order({ termPaymentRequests: [request('APPROVED')] } as any)))).toEqual(['bankPlan', 'invoice', 'pay'])
        // Kế hoạch đã gửi: giám đốc duyệt, ngân hàng vẫn chi.
        expect(open(resolve(order({ termPaymentRequests: [request('APPROVED', undefined, { plan: { status: 'PENDING_APPROVAL' } })] } as any)))).toEqual(['directorApprove', 'invoice', 'pay'])
        // Kế hoạch đã duyệt: chỉ còn chi.
        expect(open(resolve(order({ termPaymentRequests: [request('APPROVED', undefined, { plan: { status: 'APPROVED' } })] } as any)))).toEqual(['invoice', 'pay'])
        // GĐ trả lại kế hoạch: ngân hàng lập lại, chi vẫn mở.
        expect(open(resolve(order({ termPaymentRequests: [request('APPROVED', undefined, { plan: { status: 'REJECTED', decisionNote: 'Dời đợt 2' } })] } as any)))).toEqual(['bankPlan', 'invoice', 'pay'])
    })

    it('đã chi đủ khi chưa lập kế hoạch: việc kế hoạch tự xong (không còn trong dòng tiền sắp chi)', () => {
        const paid = request('PAID', undefined, { payments: [{ amountVnd: 24_130_000_000, paidAt: new Date('2026-11-10'), fundingSource: 'OWN_BANK', reconciliations: [] }] })
        const tasks = open(resolve(order({ termPaymentRequests: [paid] } as any)))
        expect(tasks).not.toContain('bankPlan')
        expect(tasks).not.toContain('directorApprove')
    })

    it('ngân hàng trả lại: việc quay về mua hàng kèm lý do', () => {
        const r = resolve(order({ termPaymentRequests: [request('BANK_RETURNED', undefined, { returnedReason: 'Sai tài khoản' })] } as any))
        expect(r.payReq.state).toBe('OPEN')
        expect(r.payReq.note).toBe('Ngân hàng trả lại: Sai tài khoản')
    })

    it('đã chi đủ, chưa khớp sao kê, chưa có hóa đơn: ngân hàng khớp sao kê, mua hàng chờ hóa đơn', () => {
        const r = resolve(order({ termPaymentRequests: [request('PAID', undefined, { payments: [payment(24_130_000_000)] })] } as any))
        expect(open(r)).toEqual(['invoice', 'match'])
        expect(r.withdraw.state).toBe('SKIPPED')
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
        expect(r.withdraw.state).toBe('OPEN')
    })

    it('có hóa đơn nhưng chưa đề nghị/chi tiền: được lập phiếu rút', () => {
        const r = resolve(order({ supplierInvoices: [postedInvoice()] } as any, { invoicedQty: 1_000_000, withdrawnQty: 0 }))
        expect(open(r)).toEqual(['payReq', 'withdraw'])
    })

    it('hóa đơn một phần: vẫn mở việc rút phần có hàng, không chờ đủ hóa đơn cả đơn', () => {
        const r = resolve(order({ supplierInvoices: [postedInvoice(9_652_000_000)] } as any, { invoicedQty: 400_000, withdrawnQty: 0 }))
        expect(open(r)).toEqual(['invoice', 'payReq', 'withdraw'])
    })

    it('đang trả một phần hoặc bị trả đề nghị: không chặn việc rút', () => {
        for (const status of ['PARTIALLY_PAID', 'BANK_RETURNED', 'DIRECTOR_REJECTED']) {
            const r = resolve(order({ supplierInvoices: [postedInvoice()], termPaymentRequests: [request(status)] } as any, { invoicedQty: 1_000_000, withdrawnQty: 0 }))
            expect(r.withdraw.state).toBe('OPEN')
        }
    })

    it('đã lập hết phần hóa đơn còn lại: chỉ kho xác nhận, chưa mở thêm việc rút vượt lượng', () => {
        const r = resolve(order({
            supplierInvoices: [postedInvoice(9_652_000_000)],
            commercialLotWithdrawals: [{ status: 'DRAFT', createdAt: NOW, confirmedAt: null, lines: [{ actualQty: 400_000 }] }],
        } as any, { invoicedQty: 400_000, withdrawnQty: 0 }))
        expect(r.withdraw.state).toBe('SKIPPED')
        expect(r.withdrawConfirm.state).toBe('OPEN')
    })

    it('rút hết hàng khi còn nợ: không đóng hồ sơ hoặc mất việc thanh toán', () => {
        const o = order({
            status: 'COMPLETED', supplierInvoices: [postedInvoice()],
            commercialLotWithdrawals: [{ status: 'CONFIRMED', createdAt: NOW, confirmedAt: NOW, lines: [{ actualQty: 1_000_000 }] }],
        } as any, { invoicedQty: 1_000_000, withdrawnQty: 1_000_000 })
        expect(commercialLotCaseFacts(o).completed).toBe(false)
        expect(resolve(o).payReq.state).toBe('OPEN')
        expect(resolve(o).withdraw.state).toBe('DONE')
    })

    it('rút hết và trả đủ nhưng chưa khớp sao kê: còn việc đối soát', () => {
        const o = order({
            status: 'COMPLETED', supplierInvoices: [postedInvoice()],
            termPaymentRequests: [request('PAID', undefined, { payments: [payment(24_130_000_000)] })],
            commercialLotWithdrawals: [{ status: 'CONFIRMED', createdAt: NOW, confirmedAt: NOW, lines: [{ actualQty: 1_000_000 }] }],
        } as any, { invoicedQty: 1_000_000, withdrawnQty: 1_000_000 })
        expect(commercialLotCaseFacts(o).completed).toBe(false)
        expect(resolve(o).match.state).toBe('OPEN')
    })

    it('đủ hàng, tiền và đối soát mới đóng hồ sơ; hủy vẫn đóng', () => {
        const o = order({
            status: 'COMPLETED', supplierInvoices: [postedInvoice()],
            termPaymentRequests: [request('PAID', undefined, { payments: [payment(24_130_000_000, true)] })],
            commercialLotWithdrawals: [{ status: 'CONFIRMED', createdAt: NOW, confirmedAt: NOW, lines: [{ actualQty: 1_000_000 }] }],
        } as any, { invoicedQty: 1_000_000, withdrawnQty: 1_000_000 })
        expect(commercialLotCaseFacts(o).completed).toBe(true)
        expect(commercialLotCaseFacts(order({ status: 'CANCELLED' } as any)).cancelled).toBe(true)
    })
})
