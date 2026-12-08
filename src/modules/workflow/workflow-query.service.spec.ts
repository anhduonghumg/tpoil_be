import { WorkflowQueryService } from './workflow-query.service'
import { TERM_PURCHASE_FLOW_CODE } from './flows/term-purchase.flow'
import { COMMERCIAL_LOT_FLOW_CODE } from './flows/commercial-lot.flow'

const DAY = 864e5
const now = new Date('2026-11-18T03:00:00Z')

/** n việc đang mở của Mua hàng, hạn rải từ 5 ngày trước tới vài ngày sau; 3 việc đã xong hôm qua. */
function seed(n: number) {
    const rows = Array.from({ length: n }, (_, i) => ({
        id: `t${i}`,
        status: 'OPEN',
        flowCode: i % 2 ? COMMERCIAL_LOT_FLOW_CODE : TERM_PURCHASE_FLOW_CODE,
        caseId: `c${i}`,
        stepKey: 'x',
        track: '',
        departmentKey: 'PURCHASE',
        title: `Việc ${i}`,
        detail: null,
        note: null,
        availableAt: new Date(now.getTime() - 6 * DAY),
        expectedAt: new Date(now.getTime() + (i - 10) * (DAY / 4)),
        doneAt: null,
        case: { caseCode: `HS-${i}` },
    }))
    for (let i = 0; i < 3; i++)
        rows.push({ ...rows[0], id: `d${i}`, caseId: `d${i}`, status: 'DONE', doneAt: new Date(now.getTime() - DAY), case: { caseCode: `HS-D${i}` } })
    return rows
}

function service(rows: unknown[]) {
    const prisma = { workflowTask: { findMany: jest.fn().mockResolvedValue(rows) }, workflowCase: { findMany: jest.fn().mockResolvedValue([]) } }
    return { svc: new WorkflowQueryService(prisma as never), prisma }
}

describe('WorkflowQueryService.myTasks – cắt trang ở máy chủ', () => {
    it('mỗi khối trả 20 dòng đầu, kèm tổng và số đếm trên toàn bộ', async () => {
        const { svc } = service(seed(57))
        const r = await svc.myTasks(['PURCHASE'], 'week', now, {}, now)
        const sec = r.sections[0]
        expect(sec.tasks).toHaveLength(20)
        expect(sec.total).toBe(57)
        expect(sec.counts.open).toBe(57)
        expect(sec.counts.done).toBe(3)
        expect(sec.counts.late).toBe(10) // hạn trước "now": i = 0..9
        expect(r.summary.open).toBe(57)
        // Gấp nhất (hạn sớm nhất) lên đầu.
        expect(sec.tasks[0].title).toBe('Việc 0')
        expect(r.flows.map((f) => f.code).sort()).toEqual([COMMERCIAL_LOT_FLOW_CODE, TERM_PURCHASE_FLOW_CODE].sort())
    })

    it('xin thêm dòng và bật việc đã xong theo từng khối', async () => {
        const { svc } = service(seed(57))
        const r = await svc.myTasks(['PURCHASE'], 'week', now, { limits: { PURCHASE: 100 }, withDone: ['PURCHASE'] }, now)
        expect(r.sections[0].tasks).toHaveLength(60)
        expect(r.sections[0].total).toBe(60)
        expect(r.sections[0].tasks.slice(-3).every((t) => t.kind === 'done')).toBe(true)
    })

    it('lọc theo luồng, nhóm trễ và từ khóa trước khi cắt trang; tóm tắt không đổi', async () => {
        const { svc } = service(seed(57))
        const late = await svc.myTasks(['PURCHASE'], 'week', now, { focus: 'late' }, now)
        expect(late.sections[0].total).toBe(10)
        expect(late.summary.open).toBe(57)

        const lot = await svc.myTasks(['PURCHASE'], 'week', now, { flow: COMMERCIAL_LOT_FLOW_CODE }, now)
        expect(lot.sections[0].total).toBe(28)

        const kw = await svc.myTasks(['PURCHASE'], 'week', now, { q: 'hs-42' }, now)
        expect(kw.sections[0].tasks.map((t) => t.caseCode)).toEqual(['HS-42'])
    })

    it('chỉ đọc việc đã xong / trong kỳ của phòng đang xem', async () => {
        const { svc, prisma } = service([])
        await svc.myTasks(['PURCHASE'], 'week', now, {}, now)
        const where = prisma.workflowTask.findMany.mock.calls[0][0].where
        expect(where.OR[1].departmentKey).toEqual({ in: ['PURCHASE'] })
        expect(where.OR[2].departmentKey).toEqual({ in: ['PURCHASE'] })
    })
})
