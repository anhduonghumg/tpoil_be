import { resolveCase } from '../workflow-engine'
import { CONTRACT_LEGAL_FLOW, contractLegalCaseFacts, type ContractLegalCaseRecord } from './contract-legal.flow'

const d = (s: string) => new Date(s)
const NOW = d('2026-11-25T03:00:00Z')

/** Hợp đồng mua bán mẫu, hết hạn 31/12/2026. */
function contract(over: Partial<ContractLegalCaseRecord> = {}): ContractLegalCaseRecord {
    return {
        id: 'ct-1',
        code: 'HD-001',
        name: 'Mua bán xăng dầu 2026',
        status: 'Active',
        startDate: d('2026-01-01T00:00:00Z'),
        endDate: d('2026-12-31T00:00:00Z'),
        createdAt: d('2026-11-20T02:00:00Z'),
        updatedAt: d('2026-11-20T02:00:00Z'),
        deletedAt: null,
        customer: { code: 'KH1', name: 'Khách 1' },
        contractType: { code: 'HDMBXD', name: 'Hợp đồng mua bán xăng dầu' },
        attachments: [],
        renewals: [],
        ...over,
    } as unknown as ContractLegalCaseRecord
}
const scan = [{ id: 'att-1' }]

function resolve(c: ContractLegalCaseRecord, tracked: string[] = [], now = NOW) {
    const facts = contractLegalCaseFacts(c, new Map(tracked.map((k) => [k, d('2026-11-20T02:00:00Z')])), now)
    const steps = resolveCase(CONTRACT_LEGAL_FLOW, facts, { now, hoursOf: (k) => CONTRACT_LEGAL_FLOW.steps.find((s) => s.key === k)!.expectedHours })
    return { facts, steps: Object.fromEntries(steps.map((s) => [s.def.key, s])) }
}
const state = (r: ReturnType<typeof resolve>) => Object.fromEntries(Object.entries(r.steps).map(([k, s]) => [k, s.state]))

describe('Luồng hợp đồng: việc của Pháp chế', () => {
    it('hợp đồng nháp: phải duyệt; bản ký chờ duyệt xong; chưa tới mốc gia hạn', () => {
        const r = resolve(contract({ status: 'Draft', endDate: d('2027-06-30T00:00:00Z') } as never))
        expect(state(r)).toEqual({ review: 'OPEN', signedScan: 'BLOCKED', renew: 'SKIPPED' })
    })

    it('duyệt xong (đã có việc duyệt) mà chưa có bản ký: việc duyệt xong, mở việc bổ sung bản ký', () => {
        const r = resolve(contract({ endDate: d('2027-06-30T00:00:00Z') } as never), ['review'])
        expect(state(r)).toEqual({ review: 'DONE', signedScan: 'OPEN', renew: 'SKIPPED' })
    })

    it('hợp đồng cũ thiếu bản ký: việc tính hạn từ lúc xuất hiện, không trễ ngay; lần sau giữ mốc cũ', () => {
        const old = contract({ createdAt: d('2026-03-01T02:00:00Z'), endDate: d('2027-06-30T00:00:00Z') } as never)
        const first = resolve(old)
        expect(first.steps.signedScan.state).toBe('OPEN')
        expect(first.steps.signedScan.availableAt!.getTime()).toBe(NOW.getTime())
        expect(first.steps.signedScan.expectedAt! > NOW).toBe(true)
        const later = resolve(old, ['signedScan'], d('2026-12-10T00:00:00Z'))
        expect(later.steps.signedScan.availableAt!.toISOString()).toBe('2026-11-20T02:00:00.000Z')
    })

    it('hợp đồng cũ đã hiệu lực, đã có bản ký, còn xa hạn: không có việc nào, không ghi lịch sử giả', () => {
        const r = resolve(contract({ attachments: scan, endDate: d('2027-06-30T00:00:00Z') } as never))
        expect(state(r)).toEqual({ review: 'SKIPPED', signedScan: 'SKIPPED', renew: 'SKIPPED' })
        expect(Object.values(r.facts.steps).some((s) => s.applicable)).toBe(false)
    })

    it('vào mốc 30 ngày trước hạn: mở việc gia hạn, tới lượt từ mốc đó, hạn là ngày hết hạn', () => {
        const r = resolve(contract({ attachments: scan, endDate: d('2026-12-20T00:00:00Z') } as never))
        expect(state(r).renew).toBe('OPEN')
        const end = d('2026-12-20T00:00:00Z').getTime()
        expect(r.steps.renew.expectedAt!.getTime()).toBe(end)
        expect(r.steps.renew.availableAt!.getTime()).toBeGreaterThan(d('2026-11-19T00:00:00Z').getTime())
        expect(r.steps.renew.note).toContain('còn 25 ngày')
    })

    it('chưa tới mốc 30 ngày: chưa có việc gia hạn', () => {
        const r = resolve(contract({ attachments: scan, endDate: d('2027-01-10T00:00:00Z') } as never))
        expect(state(r).renew).toBe('SKIPPED')
    })

    it('đã quá hạn mà vẫn hiệu lực: việc gia hạn mở và trễ', () => {
        const r = resolve(contract({ attachments: scan, endDate: d('2026-11-01T00:00:00Z') } as never))
        expect(state(r).renew).toBe('OPEN')
        expect(r.steps.renew.expectedAt! < NOW).toBe(true)
        expect(r.steps.renew.note).toContain('quá 24 ngày')
    })

    it('đã có hợp đồng gia hạn: việc gia hạn xong', () => {
        const r = resolve(contract({ attachments: scan, endDate: d('2026-12-20T00:00:00Z'), renewals: [{ id: 'ct-2', code: 'HD-002' }] } as never), ['renew'])
        expect(state(r).renew).toBe('DONE')
    })

    it('hợp đồng chấm dứt (thanh lý / được gia hạn): hồ sơ hoàn tất', () => {
        const r = resolve(contract({ status: 'Terminated', attachments: scan } as never), ['renew'])
        expect(r.facts.completed).toBe(true)
        expect(state(r).renew).toBe('DONE')
    })

    it('đã duyệt, đã có bản ký, chưa tới mốc gia hạn: hồ sơ tạm đóng; tới mốc thì mở lại', () => {
        const c = contract({ attachments: scan, endDate: d('2027-01-10T00:00:00Z') } as never)
        expect(resolve(c, ['review', 'signedScan']).facts.completed).toBe(true)
        expect(resolve(c, ['review', 'signedScan'], d('2026-12-15T00:00:00Z')).facts.completed).toBe(false)
        expect(resolve(contract(), ['review']).facts.completed).toBe(false)
    })

    it('hợp đồng hủy hoặc đã xóa: hồ sơ hủy', () => {
        expect(resolve(contract({ status: 'Cancelled' } as never)).facts.cancelled).toBe(true)
        expect(resolve(contract({ deletedAt: NOW } as never)).facts.cancelled).toBe(true)
    })
})
