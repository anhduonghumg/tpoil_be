import { resolveCase } from '../workflow-engine'
import {
    SALES_ORDER_FLOW,
    SALES_WITHDRAWAL_FLOW,
    salesOrderCaseFacts,
    salesWithdrawalCaseFacts,
    type SalesOrderCaseRecord,
    type SalesWithdrawalCaseRecord,
} from './sales.flow'

const d = (s: string) => new Date(s)
const NOW = d('2026-11-25T03:00:00Z')

/** Đơn lẻ mẫu: 11.175 lít DO, đã gửi duyệt. */
function order(over: Partial<SalesOrderCaseRecord> = {}): SalesOrderCaseRecord {
    return {
        id: 'so-1',
        orderNo: 'BH26110004THUYDUONG',
        kind: 'SINGLE',
        status: 'PENDING_REVIEW',
        approvalCycle: 1,
        submittedAt: d('2026-11-25T01:00:00Z'),
        approvedAt: null,
        rejectedReason: null,
        oversellStatus: null,
        quotaOverrideStatus: null,
        lotInvoiceMode: null,
        createdAt: d('2026-11-25T00:30:00Z'),
        updatedAt: d('2026-11-25T01:00:00Z'),
        customer: { code: 'THUYDUONG', name: 'Thùy Dương' },
        lines: [{ orderedActualQty: 11_175, product: { code: 'DO05SII', name: 'DO 0,05S-II' } }],
        deliveries: [],
        reconciliation: null,
        invoices: [],
        receivableItems: [],
        ...over,
    } as unknown as SalesOrderCaseRecord
}
const approved = { status: 'WAREHOUSE_PROCESSING', approvedAt: d('2026-11-25T02:00:00Z') } as const
const delivery = (status: string) => ({ status, createdAt: d('2026-11-25T02:00:00Z'), confirmedAt: status === 'POSTED' ? d('2026-11-25T02:30:00Z') : null, returnedAt: null, returnedReason: status === 'RETURNED' ? 'Sai biển số xe' : null, updatedAt: d('2026-11-25T02:30:00Z') })
const receivable = (status: string, dueDate: Date | null, outstanding = 312_676_500) => ({ id: `r-${status}-${dueDate?.toISOString()}`, status, outstandingAmount: outstanding, dueDate, updatedAt: d('2026-11-25T02:45:00Z') })
const issuedInvoice = (receivableItems: unknown[] = []) => ({ status: 'ISSUED', issuedAt: d('2026-11-25T02:40:00Z'), createdAt: d('2026-11-25T02:35:00Z'), receivableItems })

function resolve(o: SalesOrderCaseRecord, known: string[] = []) {
    const facts = salesOrderCaseFacts(o, new Set(known), NOW)
    const steps = resolveCase(SALES_ORDER_FLOW, facts, { now: NOW, hoursOf: (k) => SALES_ORDER_FLOW.steps.find((s) => s.key === k)!.expectedHours })
    return { facts, s: Object.fromEntries(steps.map((x) => [x.def.key, x])) }
}

describe('Luồng đơn bán', () => {
    it('đơn chờ duyệt: việc duyệt của phòng Bán hàng, chưa có việc kho', () => {
        const { s, facts } = resolve(order())
        expect(s.approve.state).toBe('OPEN')
        expect(s.approve.def.department).toBe('SALES')
        expect(s.resubmit.state).toBe('SKIPPED')
        expect(s.issue.state).toBe('SKIPPED')
        expect(s.invoice.state).toBe('BLOCKED')
        expect(facts.completed).toBe(false)
    })

    it('đơn bị từ chối: Sale sửa và gửi lại, duyệt chờ bước đó', () => {
        const { s } = resolve(order({ status: 'REJECTED', rejectedReason: 'Sai giá' } as Partial<SalesOrderCaseRecord>))
        expect(s.resubmit.state).toBe('OPEN')
        expect(s.resubmit.note).toContain('Sai giá')
        expect(s.approve.state).toBe('BLOCKED')
    })

    it('gửi lại xong thì việc gửi lại là đã xong (không bị hủy)', () => {
        const { s } = resolve(order(), ['resubmit'])
        expect(s.resubmit.state).toBe('DONE')
        expect(s.approve.state).toBe('OPEN')
    })

    it('đã duyệt, có lệnh xuất: việc của kho', () => {
        const { s } = resolve(order({ ...approved, deliveries: [delivery('READY')] } as Partial<SalesOrderCaseRecord>))
        expect(s.approve.state).toBe('DONE')
        expect(s.issue.state).toBe('OPEN')
        expect(s.issue.def.department).toBe('WAREHOUSE')
        expect(s.invoice.state).toBe('BLOCKED')
    })

    it('kho trả lệnh về: việc về Sale, kho chờ', () => {
        const { s } = resolve(order({ ...approved, deliveries: [delivery('RETURNED')] } as Partial<SalesOrderCaseRecord>))
        expect(s.fixReturned.state).toBe('OPEN')
        expect(s.fixReturned.note).toBe('Sai biển số xe')
        expect(s.issue.state).toBe('BLOCKED')
    })

    it('thiếu hàng sau duyệt: Sale giữ hàng', () => {
        const { s } = resolve(order({ status: 'AWAITING_STOCK', approvedAt: d('2026-11-25T02:00:00Z') } as Partial<SalesOrderCaseRecord>))
        expect(s.stock.state).toBe('OPEN')
    })

    it('xuất xong, có chênh lệch: hóa đơn chờ Sale xử lý chênh lệch', () => {
        const { s } = resolve(
            order({ ...approved, status: 'AWAITING_RECONCILIATION', deliveries: [delivery('POSTED')], reconciliation: { lines: [{ status: 'VARIANCE', resolvedAt: null, updatedAt: NOW }] } } as Partial<SalesOrderCaseRecord>),
        )
        expect(s.issue.state).toBe('DONE')
        expect(s.reconcile.state).toBe('OPEN')
        expect(s.invoice.state).toBe('BLOCKED')
    })

    it('xuất xong, khớp: kế toán xuất hóa đơn', () => {
        const { s } = resolve(order({ ...approved, status: 'AWAITING_INVOICE', deliveries: [delivery('POSTED')], reconciliation: { lines: [{ status: 'MATCHED', resolvedAt: null, updatedAt: NOW }] } } as Partial<SalesOrderCaseRecord>))
        expect(s.reconcile.state).toBe('SKIPPED')
        expect(s.invoice.state).toBe('OPEN')
        expect(s.invoice.def.department).toBe('ACCOUNTING')
    })

    it('trả chậm chưa tới mốc nhắc: chưa có việc thu tiền nhưng hồ sơ vẫn mở', () => {
        const { s, facts } = resolve(order({ ...approved, status: 'COMPLETED', deliveries: [delivery('POSTED')], invoices: [issuedInvoice([receivable('OPEN', d('2026-12-25T00:00:00Z'))])] } as Partial<SalesOrderCaseRecord>))
        expect(s.invoice.state).toBe('DONE')
        expect(s.collect.state).toBe('SKIPPED')
        expect(facts.completed).toBe(false)
    })

    it('gần đến hạn: Sale thu tiền, hạn là ngày đến hạn', () => {
        const { s } = resolve(order({ ...approved, status: 'COMPLETED', deliveries: [delivery('POSTED')], invoices: [issuedInvoice([receivable('OPEN', d('2026-11-26T00:00:00Z'))])] } as Partial<SalesOrderCaseRecord>))
        expect(s.collect.state).toBe('OPEN')
        expect(s.collect.def.department).toBe('SALES')
        expect(s.collect.note).toContain('312.676.500')
        expect(s.collect.expectedAt!.getTime()).toBe(d('2026-11-26T23:59:59.999Z').getTime())
    })

    it('thu đủ: hồ sơ xong', () => {
        const { s, facts } = resolve(order({ ...approved, status: 'COMPLETED', deliveries: [delivery('POSTED')], invoices: [issuedInvoice([receivable('SETTLED', d('2026-11-26T00:00:00Z'), 0)])] } as Partial<SalesOrderCaseRecord>), ['collect'])
        expect(s.collect.state).toBe('DONE')
        expect(facts.completed).toBe(true)
    })

    it('đơn lô xuất hóa đơn theo lần rút: hồ sơ đơn lô chỉ có duyệt', () => {
        const { s, facts } = resolve(order({ kind: 'LOT', status: 'CONFIRMED', approvedAt: d('2026-11-25T02:00:00Z'), lotInvoiceMode: 'ON_WITHDRAWAL' } as Partial<SalesOrderCaseRecord>))
        expect(s.approve.state).toBe('DONE')
        for (const k of ['stock', 'fixReturned', 'issue', 'reconcile', 'invoice', 'collect']) expect(s[k].state).toBe('SKIPPED')
        expect(facts.completed).toBe(true)
    })

    it('đơn lô xuất hóa đơn khi xác nhận: kế toán xuất hóa đơn cả lô ngay sau duyệt', () => {
        const { s } = resolve(order({ kind: 'LOT', status: 'CONFIRMED', approvedAt: d('2026-11-25T02:00:00Z'), lotInvoiceMode: 'ON_CONFIRMATION' } as Partial<SalesOrderCaseRecord>))
        expect(s.invoice.state).toBe('OPEN')
    })

    it('đơn hủy thì hồ sơ hủy', () => {
        expect(resolve(order({ status: 'CANCELLED' } as Partial<SalesOrderCaseRecord>)).facts.cancelled).toBe(true)
    })
})

describe('Luồng rút lô', () => {
    function withdrawal(over: Partial<SalesWithdrawalCaseRecord> = {}): SalesWithdrawalCaseRecord {
        return {
            id: 'w-1',
            requestNo: 'RL26110001',
            status: 'PENDING_REVIEW',
            approvalCycle: 1,
            submittedAt: d('2026-11-25T01:00:00Z'),
            approvedAt: null,
            rejectedReason: null,
            createdAt: d('2026-11-25T00:30:00Z'),
            updatedAt: d('2026-11-25T01:00:00Z'),
            customer: { code: 'SONHAI', name: 'Sơn Hải' },
            salesOrder: { orderNo: 'BH26090001SONHAI', lotInvoiceMode: 'ON_WITHDRAWAL' },
            lines: [{ requestedQty: 5_000, product: { code: 'E10III', name: 'E10' } }],
            deliveries: [],
            reconciliation: null,
            invoices: [],
            receivableItems: [],
            ...over,
        } as unknown as SalesWithdrawalCaseRecord
    }
    const resolveW = (w: SalesWithdrawalCaseRecord) =>
        Object.fromEntries(
            resolveCase(SALES_WITHDRAWAL_FLOW, salesWithdrawalCaseFacts(w, new Set(), NOW), { now: NOW, hoursOf: (k) => SALES_WITHDRAWAL_FLOW.steps.find((s) => s.key === k)!.expectedHours }).map((x) => [x.def.key, x]),
        )

    it('chưa tìm được lô nguồn: Sale chọn lô, duyệt chờ', () => {
        const s = resolveW(withdrawal({ status: 'NEED_SOURCE' } as Partial<SalesWithdrawalCaseRecord>))
        expect(s.source.state).toBe('OPEN')
        expect(s.approve.state).toBe('BLOCKED')
    })

    it('đã duyệt, có lệnh xuất: kho xuất; lô xuất hóa đơn theo lần rút thì có việc hóa đơn', () => {
        const s = resolveW(withdrawal({ status: 'WAREHOUSE_PROCESSING', approvedAt: d('2026-11-25T02:00:00Z'), deliveries: [delivery('READY')] } as Partial<SalesWithdrawalCaseRecord>))
        expect(s.issue.state).toBe('OPEN')
        expect(s.invoice.state).toBe('BLOCKED')
    })

    it('lô xuất hóa đơn khi xác nhận: lần rút không có việc hóa đơn', () => {
        const s = resolveW(withdrawal({ status: 'ISSUED', approvedAt: d('2026-11-25T02:00:00Z'), salesOrder: { orderNo: 'BH1', lotInvoiceMode: 'ON_CONFIRMATION' }, deliveries: [delivery('POSTED')] } as Partial<SalesWithdrawalCaseRecord>))
        expect(s.invoice.state).toBe('SKIPPED')
    })
})
