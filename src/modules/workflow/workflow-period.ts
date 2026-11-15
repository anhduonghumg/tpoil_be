/** Kỳ xem việc theo giờ Việt Nam (UTC+7): ngày, tuần (thứ Hai–Chủ nhật), tháng. */
export type PeriodKind = 'day' | 'week' | 'month'
export type Period = { kind: PeriodKind; start: Date; end: Date }

const VN_OFFSET = 7 * 3_600_000
const DAY = 24 * 3_600_000

/** Ngày theo giờ VN dạng { y, m, d } của một thời điểm. */
function vnParts(t: Date) {
    const v = new Date(t.getTime() + VN_OFFSET)
    return { y: v.getUTCFullYear(), m: v.getUTCMonth(), d: v.getUTCDate(), wd: v.getUTCDay() }
}
/** 0h ngày y-m-d giờ VN. */
function vnMidnight(y: number, m: number, d: number) {
    return new Date(Date.UTC(y, m, d) - VN_OFFSET)
}

export function parseVnDate(input: string | undefined, fallback: Date) {
    if (input && /^\d{4}-\d{2}-\d{2}$/.test(input)) {
        const [y, m, d] = input.split('-').map(Number)
        return vnMidnight(y, m - 1, d)
    }
    const p = vnParts(fallback)
    return vnMidnight(p.y, p.m, p.d)
}

export function periodOf(kind: PeriodKind, anchor: Date): Period {
    const p = vnParts(anchor)
    if (kind === 'day') {
        const start = vnMidnight(p.y, p.m, p.d)
        return { kind, start, end: new Date(start.getTime() + DAY) }
    }
    if (kind === 'week') {
        const start = vnMidnight(p.y, p.m, p.d - ((p.wd + 6) % 7))
        return { kind, start, end: new Date(start.getTime() + 7 * DAY) }
    }
    return { kind, start: vnMidnight(p.y, p.m, 1), end: vnMidnight(p.y, p.m + 1, 1) }
}

/** Kỳ liền trước / liền sau. */
export function shiftPeriod(period: Period, steps: number): Period {
    if (period.kind === 'month') {
        const p = vnParts(period.start)
        return periodOf('month', vnMidnight(p.y, p.m + steps, 1))
    }
    const size = period.kind === 'day' ? DAY : 7 * DAY
    return periodOf(period.kind, new Date(period.start.getTime() + steps * size))
}

/** Các cột của biểu đồ: 7 ngày (xem ngày/tuần) hoặc các tuần trong tháng. */
export function chartBuckets(period: Period): { start: Date; end: Date; label: string }[] {
    const fmt = (t: Date) => {
        const p = vnParts(t)
        return `${String(p.d).padStart(2, '0')}/${String(p.m + 1).padStart(2, '0')}`
    }
    if (period.kind === 'month') {
        const out: { start: Date; end: Date; label: string }[] = []
        let s = periodOf('week', period.start).start
        while (s < period.end) {
            const e = new Date(s.getTime() + 7 * DAY)
            const from = s < period.start ? period.start : s
            const to = e > period.end ? period.end : e
            out.push({ start: from, end: to, label: `${fmt(from)}–${fmt(new Date(to.getTime() - DAY))}` })
            s = e
        }
        return out
    }
    const first = period.kind === 'week' ? period.start : new Date(period.start.getTime() - 6 * DAY)
    return Array.from({ length: 7 }, (_, i) => {
        const s = new Date(first.getTime() + i * DAY)
        return { start: s, end: new Date(s.getTime() + DAY), label: fmt(s) }
    })
}
