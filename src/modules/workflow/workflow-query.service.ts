import { Injectable, NotFoundException } from '@nestjs/common'
import { WorkflowTaskStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { COMMERCIAL_LOT_FLOW } from './flows/commercial-lot.flow'
import { CONTRACT_LEGAL_FLOW } from './flows/contract-legal.flow'
import { COMMERCIAL_RETAIL_FLOW } from './flows/commercial-retail.flow'
import { SALES_ORDER_FLOW, SALES_WITHDRAWAL_FLOW } from './flows/sales.flow'
import { TERM_PURCHASE_FLOW } from './flows/term-purchase.flow'
import { chartBuckets, type Period, type PeriodKind, periodOf, shiftPeriod } from './workflow-period'
import type { ProjectedStep } from './workflow-sync.service'
import { WORKFLOW_DEPARTMENT_LABELS, type WorkflowDepartmentKey, type WorkflowFlowDef } from './workflow.types'

const FLOWS: Record<string, WorkflowFlowDef> = {
    [TERM_PURCHASE_FLOW.code]: TERM_PURCHASE_FLOW,
    [COMMERCIAL_LOT_FLOW.code]: COMMERCIAL_LOT_FLOW,
    [COMMERCIAL_RETAIL_FLOW.code]: COMMERCIAL_RETAIL_FLOW,
    [CONTRACT_LEGAL_FLOW.code]: CONTRACT_LEGAL_FLOW,
    [SALES_ORDER_FLOW.code]: SALES_ORDER_FLOW,
    [SALES_WITHDRAWAL_FLOW.code]: SALES_WITHDRAWAL_FLOW,
}
const ACTIVE: WorkflowTaskStatus[] = [WorkflowTaskStatus.OPEN, WorkflowTaskStatus.IN_PROGRESS]
const DAY = 24 * 3_600_000
/** Hồ sơ mở quá ngần này ngày thì nhắc nhẹ (TERM thường xong khoảng 3 tuần). */
const LONG_OPEN_DAYS = 21
/** Các trạm của luồng TERM trên màn tổng quan (gom các bước liền nhau). */
const TERM_STATIONS = [
    { key: 'doc', label: 'Lập hồ sơ', steps: ['estimate', 'orderDoc'] },
    { key: 'money', label: 'Thanh toán', steps: ['payReq', 'bankPlan', 'directorApprove', 'pay', 'match'] },
    { key: 'ship', label: 'Thuê tàu', steps: ['charter', 'confirm', 'sail'] },
    { key: 'goods', label: 'Giao nhận & kho', steps: ['receipt', 'stockIn', 'release'] },
    { key: 'price', label: 'Chi phí & giá', steps: ['cost', 'boss', 'billPrice', 'finalPrice'] },
    { key: 'settle', label: 'Quyết toán', steps: ['settle', 'refund'] },
    { key: 'close', label: 'Hoàn tất', steps: ['complete'] },
]

/** Một dòng trong danh sách việc. */
export type TaskRow = {
    id: string | null
    kind: 'open' | 'done' | 'projected'
    flowCode: string
    flowLabel: string
    caseId: string
    caseCode: string
    stepKey: string
    track: string
    departmentKey: string
    title: string
    detail: string | null
    note: string | null
    status: WorkflowTaskStatus | 'PROJECTED'
    availableAt: string
    expectedAt: string
    doneAt: string | null
    /** Chưa xong từ kỳ trước chuyển sang. */
    carried: boolean
    /** Xem kỳ đã qua: việc của kỳ đó chưa xong trong kỳ, chuyển sang kỳ sau. */
    carriedOut: boolean
    action: { label: string; path: string } | null
    /** Việc dự kiến: đang chờ bước nào của phòng nào. */
    waitingOn: { stepKey: string; departmentKey: string; label: string }[]
}

/** Mỗi khối trên màn Việc của tôi trả trước chừng này dòng; "Hiện thêm" xin thêm theo bội số này. */
export const MY_TASKS_PAGE = 20
const MY_TASKS_MAX = 500

/** Bộ lọc và số dòng mỗi khối cho màn Việc của tôi. */
export type MyTasksView = {
    /** Số dòng muốn xem theo từng khối (mã phòng → số dòng). */
    limits?: Record<string, number>
    /** Các khối đang bật "hiện việc đã xong". */
    withDone?: string[]
    flow?: string
    focus?: 'late' | 'carried' | 'projected'
    q?: string
}

type TaskLike = {
    id: string | null
    status: WorkflowTaskStatus | 'PROJECTED'
    flowCode: string
    caseId: string
    caseCode: string
    stepKey: string
    track: string
    departmentKey: string
    title: string
    detail: string | null
    note: string | null
    availableAt: Date
    expectedAt: Date
    doneAt: Date | null
    waitingOn?: string[]
}

@Injectable()
export class WorkflowQueryService {
    constructor(private readonly prisma: PrismaService) {}

    // ============ Việc của tôi ============
    async myTasks(departments: WorkflowDepartmentKey[], kind: PeriodKind, anchor: Date, view: MyTasksView = {}, now = new Date()) {
        const period = periodOf(kind, anchor)
        const { tasks, projected } = await this.load(period, now, departments)
        const pick = (t: TaskLike) => this.inPeriod(t, period, now)

        const own = new Set<string>(departments)
        const sections: { departmentKey: string; label: string; own: boolean; tasks: TaskRow[] }[] = []
        for (const dep of departments) {
            const rows = [...tasks, ...projected].filter((t) => t.departmentKey === dep).map(pick).filter((r): r is TaskRow => !!r)
            sections.push({ departmentKey: dep, label: WORKFLOW_DEPARTMENT_LABELS[dep], own: true, tasks: sortRows(rows) })
        }

        // Việc phòng khác chỉ hiện khi bước tiếp theo của phòng mình CHỈ CÒN chờ đúng việc đó
        // (mọi bước nó chờ đều là việc đang mở của phòng khác). Bước còn xa, hoặc phòng mình
        // còn việc phải tự làm trước, thì không kéo việc phòng khác vào. Việc đã xong không hiện.
        const key = (flowCode: string, caseId: string, stepKey: string) => `${flowCode}:${caseId}:${stepKey}`
        const openByStep = new Map(tasks.filter((t) => ACTIVE.includes(t.status as WorkflowTaskStatus)).map((t) => [key(t.flowCode, t.caseId, t.stepKey), t]))
        const blockers = new Map<string, TaskLike>()
        for (const p of projected) {
            if (!own.has(p.departmentKey) || !p.waitingOn?.length) continue
            const waiting = p.waitingOn.map((k) => openByStep.get(key(p.flowCode, p.caseId, k)))
            if (waiting.some((t) => !t || own.has(t.departmentKey))) continue
            for (const t of waiting) blockers.set(key(t!.flowCode, t!.caseId, t!.stepKey), t!)
        }
        const related = new Map<string, TaskRow[]>()
        for (const t of blockers.values()) {
            const row = toRow(t, 'open', { carried: t.expectedAt < period.start })
            if (!related.has(t.departmentKey)) related.set(t.departmentKey, [])
            related.get(t.departmentKey)!.push(row)
        }
        for (const [dep, rows] of related) {
            sections.push({ departmentKey: dep, label: WORKFLOW_DEPARTMENT_LABELS[dep as WorkflowDepartmentKey] ?? dep, own: false, tasks: sortRows(rows) })
        }

        const ownRows = sections.filter((s) => s.own).flatMap((s) => s.tasks)
        const flows = new Map<string, string>()
        for (const r of sections.flatMap((s) => s.tasks)) flows.set(r.flowCode, r.flowLabel)

        // Lọc + cắt trang ở máy chủ: mỗi khối chỉ trả `limit` dòng đầu (gấp nhất trước), kèm tổng và số đếm.
        // Tóm tắt trên đầu tính trên toàn bộ việc, không theo bộ lọc.
        const kw = view.q?.trim().toLowerCase()
        const isLate = (r: TaskRow) => r.kind === 'open' && new Date(r.expectedAt) < now
        const match = (r: TaskRow) =>
            (!view.flow || r.flowCode === view.flow) &&
            (view.focus !== 'late' || isLate(r)) &&
            (view.focus !== 'carried' || (r.carried && r.kind !== 'done')) &&
            (view.focus !== 'projected' || r.kind === 'projected') &&
            (!kw || `${r.title} ${r.caseCode} ${r.detail ?? ''} ${r.note ?? ''}`.toLowerCase().includes(kw))
        const paged = sections.map((s) => {
            const rows = s.tasks.filter(match)
            const notDone = rows.filter((r) => r.kind !== 'done')
            const done = rows.filter((r) => r.kind === 'done')
            const list = view.withDone?.includes(s.departmentKey) ? [...notDone, ...done] : notDone
            const limit = Math.min(Math.max(view.limits?.[s.departmentKey] ?? MY_TASKS_PAGE, 1), MY_TASKS_MAX)
            return {
                departmentKey: s.departmentKey,
                label: s.label,
                own: s.own,
                tasks: list.slice(0, limit),
                total: list.length,
                counts: {
                    open: notDone.filter((r) => r.kind === 'open').length,
                    late: notDone.filter(isLate).length,
                    carried: notDone.filter((r) => r.carried).length,
                    projected: notDone.filter((r) => r.kind === 'projected').length,
                    done: done.length,
                },
            }
        })

        return {
            period: { kind, start: period.start.toISOString(), end: period.end.toISOString() },
            departments,
            flows: [...flows].map(([code, label]) => ({ code, label })),
            summary: {
                open: ownRows.filter((r) => r.kind === 'open').length,
                late: ownRows.filter(isLate).length,
                carriedIn: ownRows.filter((r) => r.carried && r.kind !== 'done').length,
                done: ownRows.filter((r) => r.kind === 'done' && !r.carriedOut).length,
                projected: ownRows.filter((r) => r.kind === 'projected').length,
                related: sections.filter((s) => !s.own).reduce((a, s) => a + s.tasks.filter((r) => r.kind === 'open').length, 0),
            },
            sections: paged,
        }
    }

    // ============ Hiệu suất ============
    async performance(departments: WorkflowDepartmentKey[], kind: PeriodKind, anchor: Date, now = new Date()) {
        const period = periodOf(kind, anchor)
        const from = shiftPeriod(period, -7).start
        const tasks = (
            await this.prisma.workflowTask.findMany({
                where: {
                    departmentKey: { in: departments },
                    status: { not: 'CANCELLED' },
                    OR: [{ doneAt: { gte: from } }, { status: { in: ACTIVE } }, { availableAt: { gte: from } }],
                },
            })
        ).map(toLike)

        const statsOf = (p: Period) => {
            const rows = tasks.map((t) => this.inPeriod(t, p, now)).filter((r): r is TaskRow => !!r)
            const done = rows.filter((r) => r.kind === 'done' && !r.carriedOut)
            const onTime = done.filter((r) => r.doneAt! <= r.expectedAt).length
            const avg = done.length ? done.reduce((a, r) => a + (new Date(r.doneAt!).getTime() - new Date(r.availableAt).getTime()), 0) / done.length / DAY : null
            return {
                total: rows.length,
                done: done.length,
                onTimePct: done.length ? Math.round((onTime / done.length) * 100) : null,
                avgDays: avg === null ? null : Math.round(avg * 10) / 10,
                carriedIn: rows.filter((r) => r.carried).length,
                carriedOut: rows.filter((r) => r.carriedOut).length,
                late: rows.filter((r) => r.kind === 'open' && new Date(r.expectedAt) < now).length,
            }
        }

        return {
            period: { kind, start: period.start.toISOString(), end: period.end.toISOString() },
            current: statsOf(period),
            previous: statsOf(shiftPeriod(period, -1)),
            trend: Array.from({ length: 8 }, (_, i) => {
                const p = shiftPeriod(period, i - 7)
                const s = statsOf(p)
                return { start: p.start.toISOString(), done: s.done, onTimePct: s.onTimePct }
            }),
            chart: chartBuckets(period).map((b) => ({
                label: b.label,
                start: b.start.toISOString(),
                done: tasks.filter((t) => t.doneAt && t.doneAt >= b.start && t.doneAt < b.end).length,
                arrived: tasks.filter((t) => t.availableAt >= b.start && t.availableAt < b.end).length,
            })),
            byDepartment: departments.map((dep) => {
                const mine = tasks.filter((t) => t.departmentKey === dep)
                const done = mine.filter((t) => t.doneAt && t.doneAt >= period.start && t.doneAt < period.end)
                return {
                    departmentKey: dep,
                    label: WORKFLOW_DEPARTMENT_LABELS[dep],
                    open: mine.filter((t) => ACTIVE.includes(t.status as WorkflowTaskStatus)).length,
                    done: done.length,
                    onTimePct: done.length ? Math.round((done.filter((t) => t.doneAt! <= t.expectedAt).length / done.length) * 100) : null,
                }
            }),
        }
    }

    // ============ Hồ sơ: 4 nhánh + nhật ký ============
    async caseDetail(flowCode: string, caseId: string) {
        const flow = FLOWS[flowCode]
        const wfCase = await this.prisma.workflowCase.findUnique({
            where: { flowCode_caseId: { flowCode, caseId } },
            include: { tasks: { include: { events: { orderBy: { at: 'desc' } } } } },
        })
        if (!flow || !wfCase) throw new NotFoundException('Không tìm thấy hồ sơ trong hộp việc')
        const meta = (wfCase.meta ?? {}) as { detail?: string; projected?: ProjectedStep[] }
        const projected = new Map((meta.projected ?? []).map((p) => [p.stepKey, p]))
        const tasks = new Map(wfCase.tasks.map((t) => [t.stepKey, t]))

        const tracks = (['DOC', 'MONEY', 'SHIP', 'GOODS'] as const).map((track) => ({
            track,
            steps: flow.steps
                .filter((s) => s.track === track)
                .map((s) => {
                    const t = tasks.get(s.key)
                    const p = projected.get(s.key)
                    const state = t && t.status === 'DONE' ? 'DONE' : t && ACTIVE.includes(t.status) ? 'OPEN' : p ? 'BLOCKED' : 'SKIPPED'
                    return {
                        stepKey: s.key,
                        label: s.label,
                        title: s.title,
                        departmentKey: s.department,
                        state,
                        taskId: t?.id ?? null,
                        status: t?.status ?? null,
                        availableAt: (t?.availableAt ?? (p ? new Date(p.availableAt) : null))?.toISOString() ?? null,
                        expectedAt: (t?.expectedAt ?? (p ? new Date(p.expectedAt) : null))?.toISOString() ?? null,
                        doneAt: t?.doneAt?.toISOString() ?? null,
                        note: t?.note ?? null,
                        action: state === 'OPEN' ? { label: s.action.label, path: s.action.path.replace(':caseId', caseId) } : null,
                        waitingOn: p?.waitingOn ?? [],
                    }
                })
                .filter((s) => s.state !== 'SKIPPED'),
        })).filter((t) => t.steps.length)

        // Việc đã hủy (bước không còn áp dụng / bị đẩy lùi) không đưa vào nhật ký để khỏi gây hiểu nhầm.
        const log = wfCase.tasks
            .filter((t) => t.status !== 'CANCELLED')
            .flatMap((t) => t.events.map((e) => ({ at: e.at.toISOString(), type: e.type, stepKey: t.stepKey, title: t.title, departmentKey: t.departmentKey, note: e.note })))
            .sort((a, b) => b.at.localeCompare(a.at))

        return {
            flowCode,
            flowLabel: flow.label,
            caseId,
            caseCode: wfCase.caseCode,
            title: wfCase.title,
            detail: meta.detail ?? null,
            openedAt: wfCase.openedAt.toISOString(),
            completedAt: wfCase.completedAt?.toISOString() ?? null,
            cancelledAt: wfCase.cancelledAt?.toISOString() ?? null,
            projectedEndAt: wfCase.projectedEndAt?.toISOString() ?? null,
            ageDays: Math.floor(((wfCase.completedAt ?? new Date()).getTime() - wfCase.openedAt.getTime()) / DAY),
            tracks,
            log,
        }
    }

    /** Số việc đang mở của các phòng, hiện trên menu. */
    async badges(departments: WorkflowDepartmentKey[]) {
        const rows = await this.prisma.workflowTask.groupBy({
            by: ['departmentKey'],
            where: { departmentKey: { in: departments }, status: { in: ACTIVE } },
            _count: { _all: true },
        })
        const byDept = Object.fromEntries(rows.map((r) => [r.departmentKey, r._count._all]))
        return { total: rows.reduce((a, r) => a + r._count._all, 0), byDepartment: byDept }
    }

    // ============ Tổng quan một phòng ============
    /**
     * Bức tranh của phòng: số liệu hôm nay/tuần này, luồng TERM theo trạm (trạm nào đang ùn),
     * hồ sơ đang chạy, việc sắp tới lượt, hoạt động gần đây, xu hướng 8 tuần.
     */
    async overview(department: WorkflowDepartmentKey, now = new Date()) {
        // Pháp chế theo dõi hồ sơ hợp đồng, Bán hàng theo dõi đơn bán; các phòng khác theo dõi hồ sơ TERM.
        const flow = department === 'LEGAL' ? CONTRACT_LEGAL_FLOW : department === 'SALES' ? SALES_ORDER_FLOW : TERM_PURCHASE_FLOW
        const isTerm = flow === TERM_PURCHASE_FLOW
        // Hợp đồng sống cả năm: tuổi hồ sơ không nói lên gì, chỉ TERM mới nhắc "quá 3 tuần".
        const longOpenDays = isTerm ? LONG_OPEN_DAYS : null
        const stationDefs = isTerm ? TERM_STATIONS : flow.steps.map((s) => ({ key: s.key, label: s.label, steps: [s.key] }))
        const week = periodOf('week', now)
        const today = periodOf('day', now)
        const from = shiftPeriod(week, -7).start

        const [open, deptRecent, cases, events] = await Promise.all([
            this.prisma.workflowTask.findMany({ where: { status: { in: ACTIVE } }, include: { case: { select: { caseCode: true } } } }),
            this.prisma.workflowTask.findMany({
                where: { departmentKey: department, status: { not: 'CANCELLED' }, OR: [{ availableAt: { gte: from } }, { doneAt: { gte: from } }] },
            }),
            this.prisma.workflowCase.findMany({
                where: { flowCode: flow.code, completedAt: null, cancelledAt: null },
                include: {
                    tasks: {
                        where: { status: { not: 'CANCELLED' } },
                        select: { stepKey: true, status: true, departmentKey: true, title: true, expectedAt: true, availableAt: true, doneAt: true },
                    },
                },
                orderBy: { openedAt: 'asc' },
            }),
            this.prisma.workflowTaskEvent.findMany({
                where: { at: { gte: new Date(now.getTime() - 3 * DAY) }, type: { in: ['DONE', 'CREATED', 'REOPENED'] } },
                include: { task: { select: { title: true, departmentKey: true, caseId: true, flowCode: true, case: { select: { caseCode: true } } } } },
                orderBy: { at: 'desc' },
                take: 12,
            }),
        ])

        const mine = open.filter((t) => t.departmentKey === department)
        const doneWeek = deptRecent.filter((t) => t.doneAt && t.doneAt >= week.start && t.doneAt < week.end)
        const onTimeWeek = doneWeek.filter((t) => t.doneAt! <= t.expectedAt).length
        const ages = cases.map((c) => Math.floor((now.getTime() - c.openedAt.getTime()) / DAY))

        // Trạm của luồng TERM: số việc đang mở và thời gian chờ lâu nhất, để thấy trạm nào đang ùn.
        const stations = stationDefs.map((st) => {
            const here = open.filter((t) => t.flowCode === flow.code && st.steps.includes(t.stepKey))
            const waits = here.map((t) => (now.getTime() - t.availableAt.getTime()) / DAY)
            return {
                key: st.key,
                label: st.label,
                departments: [...new Set(st.steps.map((k) => flow.steps.find((s) => s.key === k)!.department))],
                open: here.length,
                late: here.filter((t) => t.expectedAt < now).length,
                maxWaitDays: waits.length ? Math.floor(Math.max(...waits)) : 0,
                mine: here.some((t) => t.departmentKey === department),
            }
        })

        const caseRows = cases.map((c, i) => {
            const meta = (c.meta ?? {}) as { detail?: string; projected?: ProjectedStep[] }
            const current = c.tasks.filter((t) => ACTIVE.includes(t.status))
            const projected = meta.projected ?? []
            return {
                flowCode: c.flowCode,
                caseId: c.caseId,
                caseCode: c.caseCode,
                detail: meta.detail ?? null,
                openedAt: c.openedAt.toISOString(),
                ageDays: ages[i],
                projectedEndAt: c.projectedEndAt?.toISOString() ?? null,
                steps: { done: c.tasks.filter((t) => t.status === 'DONE').length, total: c.tasks.length + projected.length },
                current: current
                    .sort((a, b) => a.expectedAt.getTime() - b.expectedAt.getTime())
                    .map((t) => ({ stepKey: t.stepKey, title: t.title, departmentKey: t.departmentKey, expectedAt: t.expectedAt.toISOString(), late: t.expectedAt < now })),
                hasMine: current.some((t) => t.departmentKey === department) || projected.some((p) => p.departmentKey === department),
            }
        })

        // Việc của phòng sẽ tới lượt trong 7 ngày tới (theo dự báo).
        const horizon = new Date(now.getTime() + 7 * DAY)
        const upcoming = cases
            .flatMap((c) =>
                (((c.meta ?? {}) as { projected?: ProjectedStep[] }).projected ?? [])
                    .filter((p) => p.departmentKey === department && new Date(p.availableAt) <= horizon)
                    .map((p) => ({
                        flowCode: c.flowCode,
                        caseId: c.caseId,
                        caseCode: c.caseCode,
                        title: p.title,
                        availableAt: p.availableAt,
                        waitingOn: p.waitingOn.map((k) => {
                            const w = flow.steps.find((s) => s.key === k)
                            return { label: w?.label ?? k, departmentKey: w?.department ?? '' }
                        }),
                    })),
            )
            .sort((a, b) => a.availableAt.localeCompare(b.availableAt))

        // Việc đang mở của phòng theo tình trạng hạn và theo bước (cho biểu đồ).
        const soon = new Date(now.getTime() + DAY)
        const breakdown = {
            ok: mine.filter((t) => t.expectedAt >= soon).length,
            soon: mine.filter((t) => t.expectedAt >= now && t.expectedAt < soon).length,
            late: mine.filter((t) => t.expectedAt < now).length,
        }
        const stepMap = new Map<string, { stepKey: string; title: string; open: number; late: number }>()
        for (const t of mine) {
            const row = stepMap.get(t.stepKey) ?? { stepKey: t.stepKey, title: t.title, open: 0, late: 0 }
            row.open += 1
            if (t.expectedAt < now) row.late += 1
            stepMap.set(t.stepKey, row)
        }
        const byStep = [...stepMap.values()].sort((a, b) => b.open - a.open)

        // Thời gian xử lý thực tế theo bước (8 tuần qua), so với thời gian dự kiến của bước.
        const durMap = new Map<string, { stepKey: string; title: string; total: number; count: number }>()
        for (const t of deptRecent) {
            if (!t.doneAt || t.doneAt < from) continue
            const row = durMap.get(t.stepKey) ?? { stepKey: t.stepKey, title: t.title, total: 0, count: 0 }
            row.total += Math.max(0, t.doneAt.getTime() - t.availableAt.getTime())
            row.count += 1
            durMap.set(t.stepKey, row)
        }
        const durations = [...durMap.values()]
            .map((r) => {
                const def = flow.steps.find((x) => x.key === r.stepKey)
                return {
                    stepKey: r.stepKey,
                    title: r.title,
                    count: r.count,
                    avgDays: Math.round((r.total / r.count / DAY) * 10) / 10,
                    expectedDays: def ? Math.round((def.expectedHours / 24) * 10) / 10 : null,
                }
            })
            .sort((a, b) => b.avgDays - a.avgDays)

        const trend = Array.from({ length: 8 }, (_, i) => {
            const p = shiftPeriod(week, i - 7)
            return {
                start: p.start.toISOString(),
                done: deptRecent.filter((t) => t.doneAt && t.doneAt >= p.start && t.doneAt < p.end).length,
                arrived: deptRecent.filter((t) => t.availableAt >= p.start && t.availableAt < p.end).length,
            }
        })

        return {
            department,
            label: WORKFLOW_DEPARTMENT_LABELS[department],
            kpis: {
                open: mine.length,
                late: mine.filter((t) => t.expectedAt < now).length,
                newToday: mine.filter((t) => t.availableAt >= today.start).length,
                doneToday: deptRecent.filter((t) => t.doneAt && t.doneAt >= today.start).length,
                doneWeek: doneWeek.length,
                onTimeWeekPct: doneWeek.length ? Math.round((onTimeWeek / doneWeek.length) * 100) : null,
                openCases: cases.length,
                longOpenCases: longOpenDays === null ? 0 : ages.filter((a) => a > longOpenDays).length,
            },
            caseFlow: { code: flow.code, label: isTerm ? 'Mua kỳ hạn' : 'Hợp đồng', longOpenDays },
            stations,
            cases: caseRows,
            todo: mine
                .sort((a, b) => a.expectedAt.getTime() - b.expectedAt.getTime())
                .slice(0, 8)
                .map(({ case: c, ...t }) => toRow(toLike({ ...t, caseCode: c.caseCode }), 'open')),
            upcoming: upcoming.slice(0, 8),
            activity: events.map((e) => ({
                at: e.at.toISOString(),
                type: e.type,
                title: e.task.title,
                departmentKey: e.task.departmentKey,
                caseId: e.task.caseId,
                flowCode: e.task.flowCode,
                caseCode: e.task.case.caseCode,
            })),
            trend,
            breakdown,
            byStep,
            durations,
        }
    }

    // ============ Nội bộ ============
    /**
     * Việc của các phòng đang xem; phòng khác chỉ lấy việc đang mở (để biết phòng mình đang chờ ai).
     * Việc dự kiến chỉ lấy của phòng đang xem.
     */
    private async load(period: Period, now: Date, departments: WorkflowDepartmentKey[]) {
        const prevStart = shiftPeriod(period, -1).start
        const rows = await this.prisma.workflowTask.findMany({
            where: {
                status: { not: 'CANCELLED' },
                OR: [
                    { status: { in: ACTIVE } },
                    { departmentKey: { in: departments }, doneAt: { gte: prevStart } },
                    { departmentKey: { in: departments }, expectedAt: { gte: prevStart, lt: period.end } },
                ],
            },
            include: { case: { select: { caseCode: true } } },
        })
        const tasks = rows.map(({ case: c, ...t }) => toLike({ ...t, caseCode: c.caseCode }))
        // Việc dự kiến tới lượt chỉ có nghĩa khi xem kỳ hiện tại hoặc tương lai.
        const projected: TaskLike[] = []
        if (period.end > now) {
            const cases = await this.prisma.workflowCase.findMany({
                where: { completedAt: null, cancelledAt: null },
                select: { flowCode: true, caseId: true, caseCode: true, meta: true },
            })
            for (const c of cases) {
                const meta = (c.meta ?? {}) as { detail?: string; projected?: ProjectedStep[] }
                const flow = FLOWS[c.flowCode]
                for (const p of meta.projected ?? []) {
                    if (!departments.includes(p.departmentKey as WorkflowDepartmentKey)) continue
                    const def = flow?.steps.find((s) => s.key === p.stepKey)
                    projected.push({
                        id: null,
                        status: 'PROJECTED',
                        flowCode: c.flowCode,
                        caseId: c.caseId,
                        caseCode: c.caseCode,
                        stepKey: p.stepKey,
                        track: def?.track ?? '',
                        departmentKey: p.departmentKey,
                        title: p.title,
                        detail: meta.detail ?? null,
                        note: null,
                        availableAt: new Date(p.availableAt),
                        expectedAt: new Date(p.expectedAt),
                        doneAt: null,
                        waitingOn: p.waitingOn,
                    })
                }
            }
        }
        return { tasks, projected }
    }

    /**
     * Việc có thuộc kỳ đang xem không, và gắn nhãn chuyển kỳ.
     * - Kỳ hiện tại: việc đang mở có ngày dự kiến tới hết kỳ (gồm việc trễ từ kỳ trước) + việc xong trong kỳ.
     * - Kỳ đã qua: việc xong trong kỳ + việc dự kiến trong kỳ nhưng không xong kịp (chuyển kỳ sau).
     * - Kỳ tới: việc dự kiến xong trong kỳ, kể cả việc chưa tới lượt.
     */
    private inPeriod(t: TaskLike, p: Period, now: Date): TaskRow | null {
        const isCurrent = p.start <= now && now < p.end
        const isPast = p.end <= now
        const within = (d: Date) => d >= p.start && d < p.end

        if (t.status === 'DONE' && t.doneAt) {
            if (within(t.doneAt)) return toRow(t, 'done', { carried: t.expectedAt < p.start && t.availableAt < p.start })
            if (isPast && within(t.expectedAt) && t.doneAt >= p.end) return toRow(t, 'done', { carriedOut: true })
            return null
        }
        if (t.status === 'PROJECTED') return !isPast && within(t.expectedAt) ? toRow(t, 'projected') : null
        if (t.status === 'CANCELLED') return null
        // Việc đang mở. Kỳ hiện tại: việc đã tới lượt là việc phải làm ngay, hiện hết dù hạn dự kiến
        // rơi sang kỳ sau (VD xác nhận tàu hạn 3 ngày, mở cuối tuần vẫn phải thấy trong tuần này).
        if (isCurrent) return toRow(t, 'open', { carried: t.expectedAt < p.start })
        if (isPast) return t.availableAt < p.end && t.expectedAt < p.end ? toRow(t, 'open', { carriedOut: true, carried: t.expectedAt < p.start }) : null
        return within(t.expectedAt) ? toRow(t, 'open') : null
    }
}

function toLike(t: {
    id: string
    status: WorkflowTaskStatus
    flowCode: string
    caseId: string
    stepKey: string
    track: string
    departmentKey: string
    title: string
    detail: string | null
    note: string | null
    availableAt: Date
    expectedAt: Date
    doneAt: Date | null
    caseCode?: string
}): TaskLike {
    return { ...t, caseCode: t.caseCode ?? '' }
}

function toRow(t: TaskLike, kind: TaskRow['kind'], flags: { carried?: boolean; carriedOut?: boolean } = {}): TaskRow {
    const flow = FLOWS[t.flowCode]
    const def = flow?.steps.find((s) => s.key === t.stepKey)
    return {
        id: t.id,
        kind,
        flowCode: t.flowCode,
        flowLabel: flow?.label ?? t.flowCode,
        caseId: t.caseId,
        caseCode: t.caseCode,
        stepKey: t.stepKey,
        track: t.track,
        departmentKey: t.departmentKey,
        title: t.title,
        detail: t.detail,
        note: t.note,
        status: t.status,
        availableAt: t.availableAt.toISOString(),
        expectedAt: t.expectedAt.toISOString(),
        doneAt: t.doneAt?.toISOString() ?? null,
        carried: !!flags.carried,
        carriedOut: !!flags.carriedOut,
        action: kind === 'open' && def ? { label: def.action.label, path: def.action.path.replace(':caseId', t.caseId) } : null,
        waitingOn: (t.waitingOn ?? []).map((k) => {
            const w = flow?.steps.find((s) => s.key === k)
            return { stepKey: k, departmentKey: w?.department ?? '', label: w?.label ?? k }
        }),
    }
}

/**
 * Đang mở trước, rồi việc dự kiến, cuối cùng việc đã xong.
 * Việc đang mở: việc mới tới lượt (giao sau) lên đầu — không xếp theo hạn/ưu tiên, mức ưu tiên
 * vẫn hiện ở cột riêng. Việc dự kiến: sắp tới lượt trước. Việc đã xong: xong gần nhất trước.
 */
function sortRows(rows: TaskRow[]) {
    const rank = { open: 0, projected: 1, done: 2 } as const
    const key = (r: TaskRow) => (r.kind === 'done' ? (r.doneAt ?? '') : r.availableAt)
    return rows.sort((a, b) => {
        if (rank[a.kind] !== rank[b.kind]) return rank[a.kind] - rank[b.kind]
        const byTime = a.kind === 'projected' ? key(a).localeCompare(key(b)) : key(b).localeCompare(key(a))
        return byTime || a.expectedAt.localeCompare(b.expectedAt)
    })
}
