import type { ResolvedStep, WorkflowCaseFacts, WorkflowFlowDef } from './workflow.types'

const HOUR = 3_600_000

export type ResolveOptions = {
    now: Date
    /** Giờ dự kiến của bước (đã tính cấu hình ghi đè). */
    hoursOf: (stepKey: string) => number
    /** Lúc xong đã lưu trước đó, dùng khi chứng từ không có mốc thời gian. */
    knownDoneAt?: (stepKey: string) => Date | null | undefined
}

/**
 * Xét thứ tự các bước của một hồ sơ: bước nào đã xong, bước nào tới lượt, bước nào còn chờ.
 * Hàm thuần, không đọc DB, để kiểm thử từng tình huống.
 *
 * Bước chưa tới lượt vẫn được dự báo ngày tới lượt và ngày xong, theo nguyên tắc
 * "bước trước dự kiến xong lúc nào thì bước sau bắt đầu lúc đó".
 */
export function resolveCase(flow: WorkflowFlowDef, facts: WorkflowCaseFacts, opts: ResolveOptions): ResolvedStep[] {
    const byKey = new Map(flow.steps.map((s) => [s.key, s]))
    const out = new Map<string, ResolvedStep>()
    // Mốc "xong" dùng để tính bước sau: đã xong thì lấy lúc xong, chưa xong thì lấy ngày dự kiến.
    const finishAt = new Map<string, Date>()

    const visit = (key: string, stack: Set<string>): ResolvedStep => {
        const cached = out.get(key)
        if (cached) return cached
        if (stack.has(key)) throw new Error(`Workflow ${flow.code}: vòng lặp ở bước ${key}`)
        stack.add(key)

        const def = byKey.get(key)
        if (!def) throw new Error(`Workflow ${flow.code}: không có bước ${key}`)
        const fact = facts.steps[key] ?? { applicable: true, done: false }

        const reqs = def.requires.filter((r) => byKey.has(r)).map((r) => visit(r, stack))
        const activeReqs = reqs.filter((r) => r.state !== 'SKIPPED')
        const pending = activeReqs.filter((r) => r.state !== 'DONE')

        // Bước trước xong muộn nhất quyết định lúc bước này tới lượt.
        let startAt = facts.openedAt
        for (const r of activeReqs) {
            const f = finishAt.get(r.def.key)
            if (f && f > startAt) startAt = f
        }
        if (fact.availableAt && fact.availableAt > startAt) startAt = fact.availableAt

        let resolved: ResolvedStep
        if (!fact.applicable) {
            resolved = { def, state: 'SKIPPED', doneAt: null, note: null, availableAt: null, expectedAt: null, waitingOn: [] }
        } else if (fact.done) {
            // Mốc đã ghi lần đầu được giữ nguyên; lần đầu thì lấy mốc chứng từ, không có thì lấy lúc phát hiện.
            const doneAt = opts.knownDoneAt?.(key) ?? fact.doneAt ?? opts.now
            // Dữ liệu cũ có mốc gần đúng: không để lúc tới lượt muộn hơn lúc xong.
            const availableAt = startAt > doneAt ? doneAt : startAt
            resolved = { def, state: 'DONE', doneAt, note: fact.note ?? null, availableAt, expectedAt: plannedEnd(availableAt, def.key, fact, opts), waitingOn: [] }
            finishAt.set(key, doneAt)
        } else {
            const expectedAt = plannedEnd(startAt, def.key, fact, opts)
            const state = pending.length ? 'BLOCKED' : 'OPEN'
            resolved = {
                def,
                state,
                doneAt: null,
                note: fact.note ?? null,
                availableAt: startAt,
                expectedAt,
                waitingOn: pending.map((r) => r.def.key),
            }
            // Việc đang mở mà đã quá ngày dự kiến thì bước sau chỉ có thể bắt đầu từ bây giờ.
            finishAt.set(key, expectedAt < opts.now ? opts.now : expectedAt)
        }

        stack.delete(key)
        out.set(key, resolved)
        return resolved
    }

    for (const s of flow.steps) visit(s.key, new Set())
    return flow.steps.map((s) => out.get(s.key)!)
}

function plannedEnd(startAt: Date, key: string, fact: { expectedAt?: Date | null; dueAt?: Date | null }, opts: ResolveOptions) {
    if (fact.dueAt) return fact.dueAt
    const byHours = new Date(startAt.getTime() + opts.hoursOf(key) * HOUR)
    // Mốc riêng của bước (ví dụ ETA tàu) chỉ đẩy ngày dự kiến ra sau, không kéo lại sớm hơn.
    return fact.expectedAt && fact.expectedAt > byHours ? fact.expectedAt : byHours
}

/** Ngày dự kiến hồ sơ xong hẳn: bước chưa xong có ngày dự kiến muộn nhất. */
export function projectedEnd(steps: ResolvedStep[], now: Date): Date | null {
    let end: Date | null = null
    for (const s of steps) {
        if (s.state !== 'OPEN' && s.state !== 'BLOCKED') continue
        const e = s.expectedAt && s.expectedAt < now ? now : s.expectedAt
        if (e && (!end || e > end)) end = e
    }
    return end
}
