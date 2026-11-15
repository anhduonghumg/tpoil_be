import { resolveCase } from '../workflow-engine'
import { periodOf, shiftPeriod } from '../workflow-period'
import { TERM_PURCHASE_FLOW, termCaseFacts, type TermCaseRecord } from './term-purchase.flow'

const d = (s: string) => new Date(s)
const NOW = d('2026-11-06T02:30:00Z') // 09:30 giờ VN, thứ Sáu

/** Đơn TERM mẫu; mặc định đi biển có thuê tàu, tính giá tạm trước. */
function order(over: Partial<TermCaseRecord> = {}): TermCaseRecord {
    return {
        id: 'po-1',
        orderNo: 'TERM-2611-007',
        status: 'DRAFT',
        createdAt: d('2026-11-02T01:30:00Z'),
        updatedAt: d('2026-11-02T01:30:00Z'),
        termProfile: { transportMode: 'SEA', charterRequired: true, flowType: 'ESTIMATE_FIRST' },
        supplier: { name: 'NCC A' },
        lines: [{ orderedQty: 5_000_000, product: { name: 'DO 0,05S' } }],
        pricingRuns: [],
        termOrderDocuments: [],
        termPaymentRequests: [],
        termBankInstructions: [],
        termSettlementAdjustments: [],
        shipments: [],
        shipCharterOrders: [],
        termLogisticsCosts: [],
        receipts: [],
        ...over,
    } as unknown as TermCaseRecord
}

const run = (stages: string[], at = '2026-11-02T03:00:00Z', extra: Record<string, unknown> = {}) => ({
    status: 'DRAFT',
    postedAt: null,
    createdAt: d(at),
    updatedAt: d(at),
    stages: stages.map((stageType) => ({ stageType, totalAmountVnd: null, temporaryAmountVnd: null, ...extra })),
})

function resolve(o: TermCaseRecord, known: Record<string, Date> = {}) {
    const steps = resolveCase(TERM_PURCHASE_FLOW, termCaseFacts(o), { now: NOW, hoursOf: (k) => TERM_PURCHASE_FLOW.steps.find((s) => s.key === k)!.expectedHours, knownDoneAt: (k) => known[k] })
    return Object.fromEntries(steps.map((s) => [s.def.key, s]))
}
const open = (r: ReturnType<typeof resolve>) => Object.values(r).filter((s) => s.state === 'OPEN').map((s) => s.def.key).sort()

describe('Luồng TERM: tính việc từ chứng từ', () => {
    it('hồ sơ mới đi biển: Mua hàng lập giá tạm, Vận hành thuê tàu ngay (không chờ đơn đặt hàng)', () => {
        const r = resolve(order())
        expect(open(r)).toEqual(['charter', 'estimate'])
        expect(r.orderDoc.state).toBe('BLOCKED')
        expect(r.orderDoc.waitingOn).toEqual(['estimate'])
        expect(r.charter.def.department).toBe('OPERATIONS')
    })

    it('kiểu Hải Linh: không có bước tàu và tạm tính lần 2, giá chính thức chờ giao nhận, vẫn có Bảng sếp', () => {
        const r = resolve(order({ termProfile: { transportMode: 'SEA', charterRequired: true, flowType: 'ESTIMATE_FIRST', pricingMethod: 'HAI_LINH' } } as never))
        for (const k of ['charter', 'confirm', 'sail', 'cost', 'billPrice']) expect(r[k].state).toBe('SKIPPED')
        expect(open(r)).toEqual(['estimate'])
        expect(r.receipt.waitingOn).toEqual(['orderDoc'])
        expect(r.finalPrice.waitingOn).toEqual(['receipt'])
        expect(r.boss.state).not.toBe('SKIPPED')
    })

    it('đi đường bộ: không có các bước tàu, giao nhận chỉ chờ đơn đặt hàng', () => {
        const r = resolve(order({ termProfile: { transportMode: 'ROAD', charterRequired: false, flowType: 'ESTIMATE_FIRST' } } as never))
        for (const k of ['charter', 'confirm', 'sail', 'cost']) expect(r[k].state).toBe('SKIPPED')
        expect(r.receipt.waitingOn).toEqual(['orderDoc'])
        // Đi đường bộ thì hoàn tất không phải chờ chốt chi phí tàu.
        expect(r.complete.waitingOn).toEqual(['boss', 'settle'])
    })

    it('đơn đặt thẳng (không giá tạm): bước giá tạm bị bỏ qua, mở ngay sinh đơn', () => {
        const r = resolve(order({ termProfile: { transportMode: 'SEA', charterRequired: true, flowType: 'DIRECT_ORDER' } } as never))
        expect(r.estimate.state).toBe('SKIPPED')
        expect(r.orderDoc.state).toBe('OPEN')
    })

    it('nhánh tiền: MH gửi đề nghị → NH lập kế hoạch → GĐ duyệt; GĐ trả lại thì NH làm lại', () => {
        const base = {
            pricingRuns: [run(['ESTIMATE'])],
            termOrderDocuments: [{ status: 'ACTIVE', createdAt: d('2026-11-02T09:00:00Z') }],
        }
        const req = (status: string, plan: Record<string, unknown> | null = null) => ({
            status,
            amountVnd: 1,
            createdAt: d('2026-11-03T02:00:00Z'),
            updatedAt: d('2026-11-03T02:00:00Z'),
            approvedAt: null,
            bankCheckedAt: null,
            returnedReason: null,
            plan,
            batchItems: [],
        })

        let r = resolve(order({ ...base, termPaymentRequests: [req('PENDING_BANK_PLAN')] } as never))
        expect(r.payReq.state).toBe('DONE')
        expect(r.bankPlan.state).toBe('OPEN')
        expect(r.bankPlan.def.department).toBe('BANKING')

        r = resolve(order({ ...base, termPaymentRequests: [req('PENDING_DIRECTOR_APPROVAL', { status: 'PENDING_APPROVAL', submittedAt: d('2026-11-04T02:00:00Z'), decidedAt: null, decisionNote: null })] } as never))
        expect(r.bankPlan.state).toBe('DONE')
        expect(r.bankPlan.doneAt).toEqual(d('2026-11-04T02:00:00Z'))
        expect(r.directorApprove.state).toBe('OPEN')
        expect(r.directorApprove.def.department).toBe('EXECUTIVE')

        r = resolve(order({ ...base, termPaymentRequests: [req('DIRECTOR_REJECTED', { status: 'REJECTED', submittedAt: null, decidedAt: null, decisionNote: 'Chia 2 đợt' })] } as never))
        expect(r.bankPlan.state).toBe('OPEN')
        expect(r.bankPlan.note).toContain('Chia 2 đợt')
    })

    it('nhánh hàng: phiếu đã yêu cầu nhập kho → Kho nhập; kho giữ hàng → có việc mở xuất', () => {
        const receipt = (over: Record<string, unknown>) => ({
            status: 'CONFIRMED',
            createdAt: d('2026-11-04T08:00:00Z'),
            stockInRequestedAt: d('2026-11-04T08:00:00Z'),
            stockPostedAt: null,
            issueHeld: false,
            issueReleasedAt: null,
            ...over,
        })
        const base = { termProfile: { transportMode: 'ROAD', charterRequired: false, flowType: 'DIRECT_ORDER' }, termOrderDocuments: [{ status: 'ACTIVE', createdAt: d('2026-11-02T09:00:00Z') }] }

        let r = resolve(order({ ...base, receipts: [receipt({})] } as never))
        expect(r.receipt.state).toBe('DONE')
        expect(r.stockIn.state).toBe('OPEN')
        expect(r.stockIn.def.department).toBe('WAREHOUSE')
        expect(r.release.state).toBe('SKIPPED')

        r = resolve(order({ ...base, receipts: [receipt({ stockPostedAt: d('2026-11-05T02:00:00Z'), issueHeld: true })] } as never))
        expect(r.stockIn.state).toBe('DONE')
        expect(r.release.state).toBe('OPEN')

        r = resolve(order({ ...base, receipts: [receipt({ stockPostedAt: d('2026-11-05T02:00:00Z'), issueHeld: false, issueReleasedAt: d('2026-11-05T09:00:00Z') })] } as never))
        expect(r.release.state).toBe('DONE')
    })

    it('phiếu xác nhận mà chưa yêu cầu nhập kho: việc vẫn ở Mua hàng, có ghi chú', () => {
        const r = resolve(
            order({
                termProfile: { transportMode: 'ROAD', charterRequired: false, flowType: 'DIRECT_ORDER' },
                termOrderDocuments: [{ status: 'ACTIVE', createdAt: d('2026-11-02T09:00:00Z') }],
                receipts: [{ status: 'CONFIRMED', createdAt: d('2026-11-04T08:00:00Z'), stockInRequestedAt: null, stockPostedAt: null, issueHeld: false, issueReleasedAt: null }],
            } as never),
        )
        expect(r.receipt.state).toBe('OPEN')
        expect(r.receipt.note).toContain('chưa yêu cầu nhập kho')
    })

    it('quyết toán: giá chính thức lệch số đã đề nghị chi thì phải quyết toán trước bảng sếp', () => {
        const r = resolve(
            order({
                termProfile: { transportMode: 'ROAD', charterRequired: false, flowType: 'ESTIMATE_FIRST' },
                pricingRuns: [run(['ESTIMATE', 'BILL_NORMALIZE', 'FINAL'], '2026-11-05T02:00:00Z', { totalAmountVnd: 1_000_000 })],
                termOrderDocuments: [{ status: 'ACTIVE', createdAt: d('2026-11-02T09:00:00Z') }],
                termPaymentRequests: [
                    { status: 'PAID', amountVnd: 1_182_400, createdAt: d('2026-11-03T02:00:00Z'), updatedAt: d('2026-11-03T02:00:00Z'), approvedAt: null, bankCheckedAt: null, returnedReason: null, plan: null, batchItems: [] },
                ],
                receipts: [{ status: 'CONFIRMED', createdAt: d('2026-11-04T08:00:00Z'), stockInRequestedAt: d('2026-11-04T08:00:00Z'), stockPostedAt: d('2026-11-04T09:00:00Z'), issueHeld: false, issueReleasedAt: null }],
            } as never),
        )
        expect(r.match.state).toBe('DONE')
        expect(r.settle.state).toBe('OPEN')
        expect(r.settle.note).toContain('182.400')
        // Bảng sếp lập ngay khi có hàng; hoàn tất mới phải chờ quyết toán.
        expect(r.boss.state).toBe('OPEN')
        expect(r.complete.state).toBe('BLOCKED')
        expect(r.complete.waitingOn).toEqual(['boss', 'settle'])
    })

    it('bảng sếp lập sớm (có trước giá chính thức) vẫn không mở bước hoàn tất', () => {
        const r = resolve(
            order({
                termProfile: { transportMode: 'ROAD', charterRequired: false, flowType: 'DIRECT_ORDER' },
                pricingRuns: [run(['BOSS_SHEET'], '2026-11-05T02:00:00Z')],
                termOrderDocuments: [{ status: 'ACTIVE', createdAt: d('2026-11-02T09:00:00Z') }],
                receipts: [{ status: 'CONFIRMED', createdAt: d('2026-11-04T08:00:00Z'), stockInRequestedAt: d('2026-11-04T08:00:00Z'), stockPostedAt: null, issueHeld: false, issueReleasedAt: null }],
            } as never),
        )
        expect(r.boss.state).toBe('DONE')
        expect(r.billPrice.state).toBe('OPEN')
        expect(r.complete.state).toBe('BLOCKED')
    })

    it('việc đã xong không bao giờ có lúc tới lượt muộn hơn lúc xong', () => {
        // Bảng giá tạm ghi nhận trước cả lúc tạo hồ sơ (dữ liệu cũ).
        const r = resolve(order({ pricingRuns: [run(['ESTIMATE'], '2026-11-01T00:00:00Z')] } as never))
        expect(r.estimate.availableAt!.getTime()).toBeLessThanOrEqual(r.estimate.doneAt!.getTime())
    })

    it('dự báo: bước chưa tới lượt bắt đầu khi bước trước dự kiến xong; tàu tính theo ETA', () => {
        const r = resolve(
            order({
                pricingRuns: [run(['ESTIMATE'])],
                shipCharterOrders: [{ status: 'CONFIRMED', createdAt: d('2026-11-03T01:00:00Z'), updatedAt: d('2026-11-04T01:00:00Z'), laycanTo: null }],
                shipments: [{ status: 'CONFIRMED', eta: d('2026-11-20T05:00:00Z'), arrivedAt: null }],
            } as never),
        )
        expect(r.sail.state).toBe('OPEN')
        expect(r.sail.expectedAt).toEqual(d('2026-11-20T05:00:00Z'))
        // Giao nhận dự kiến tới lượt khi tàu dự kiến cập.
        expect(r.receipt.state).toBe('BLOCKED')
        expect(r.receipt.availableAt).toEqual(d('2026-11-20T05:00:00Z'))
    })

    it('mốc xong đã ghi lần đầu được giữ, không trôi theo lần cập nhật sau', () => {
        const first = d('2026-11-02T03:00:00Z')
        const r = resolve(order({ pricingRuns: [run(['ESTIMATE', 'BILL_NORMALIZE'], '2026-11-05T00:00:00Z')] } as never), { estimate: first })
        expect(r.estimate.doneAt).toEqual(first)
    })

    it('hồ sơ hủy / hoàn tất được nhận ra', () => {
        expect(termCaseFacts(order({ status: 'CANCELLED' } as never)).cancelled).toBe(true)
        expect(termCaseFacts(order({ status: 'COMPLETED' } as never)).completed).toBe(true)
    })
})

describe('Kỳ ngày / tuần / tháng theo giờ Việt Nam', () => {
    it('tuần bắt đầu thứ Hai 0h giờ VN', () => {
        const w = periodOf('week', NOW)
        expect(w.start.toISOString()).toBe('2026-11-01T17:00:00.000Z') // 0h 02/11 giờ VN
        expect(w.end.toISOString()).toBe('2026-11-08T17:00:00.000Z')
    })

    it('23h giờ VN vẫn thuộc ngày đó, không nhảy sang hôm sau', () => {
        const day = periodOf('day', d('2026-11-06T16:00:00Z')) // 23h 06/11 VN
        expect(day.start.toISOString()).toBe('2026-11-05T17:00:00.000Z')
    })

    it('tháng trước / tháng sau', () => {
        const m = periodOf('month', NOW)
        expect(shiftPeriod(m, -1).start.toISOString()).toBe('2026-09-30T17:00:00.000Z')
        expect(shiftPeriod(m, 1).start.toISOString()).toBe('2026-11-30T17:00:00.000Z')
    })
})
