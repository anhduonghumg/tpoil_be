/**
 * Phần tính toán thuần của màn Khách hàng 360°: không đụng CSDL, mọi ngày là chuỗi YYYY-MM-DD
 * theo giờ Việt Nam. Số liệu để phân tích nên dùng number; số tiền chốt sổ vẫn do sổ công nợ giữ.
 */

export const PAST_WEEKS = 52
export const FUTURE_WEEKS = 26
const DAY = 86_400_000

export const dayKeyVn = (value: Date) => new Date(value.getTime() + 7 * 3_600_000).toISOString().slice(0, 10)
/** Cột DATE của Postgres: Prisma trả về nửa đêm UTC. */
export const dateColumnKey = (value: Date) => value.toISOString().slice(0, 10)
export const addDays = (key: string, days: number) => new Date(Date.parse(key) + days * DAY).toISOString().slice(0, 10)
export const diffDays = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY)

/** Ngày cuối của 53 tuần: phần tử cuối là hôm nay, mỗi tuần gồm 7 ngày kết thúc ở ngày đó. */
export const weekEnds = (today: string) =>
    Array.from({ length: PAST_WEEKS + 1 }, (_, index) => addDays(today, (index - PAST_WEEKS) * 7))

/** Tuần chứa một ngày; null nếu ở tương lai hoặc trước cửa sổ. */
export function weekIndex(day: string, today: string): number | null {
    const daysAgo = diffDays(day, today)
    if (daysAgo < 0) return null
    const index = PAST_WEEKS - Math.floor(daysAgo / 7)
    return index < 0 ? null : index
}

export function bucketWeekly(points: Array<{ day: string; value: number }>, today: string) {
    const out = new Array<number>(PAST_WEEKS + 1).fill(0)
    for (const point of points) {
        const index = weekIndex(point.day, today)
        if (index != null) out[index] += point.value
    }
    return out
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
const mean = (values: number[]) => (values.length ? sum(values) / values.length : 0)
export const percentChange = (current: number, previous: number) =>
    previous > 0 ? ((current - previous) / previous) * 100 : null

export type LedgerItem = {
    openDay: string | null
    dueDay: string | null
    /** Số dư đầu kỳ nhập tay: ngày mở không phải ngày phát sinh thật. */
    isOpeningBalance: boolean
    entries: Array<{ day: string; amount: number }>
    payments: Array<{ day: string; amount: number }>
}

/** Dư nợ và nợ quá hạn cuối mỗi tuần, dựng lại từ sổ (không lấy số dư hôm nay). */
export function debtSeries(items: LedgerItem[], ends: string[]) {
    return ends.map((end) => {
        let debt = 0
        let overdue = 0
        for (const item of items) {
            let balance = 0
            for (const entry of item.entries) if (entry.day <= end) balance += entry.amount
            if (balance <= 0.5) continue
            debt += balance
            if (item.dueDay && item.dueDay < end) overdue += balance
        }
        return { debt, overdue }
    })
}

/** Khách trả sau bao nhiêu ngày kể từ ngày phát sinh, bình quân theo tiền, cho các khoản trả trong [from, to]. */
export function payStats(items: LedgerItem[], from: string, to: string) {
    let amount = 0
    let days = 0
    let late = 0
    let dueAmount = 0
    let count = 0
    for (const item of items) {
        if (item.isOpeningBalance || !item.openDay) continue
        for (const payment of item.payments) {
            if (payment.day < from || payment.day > to || payment.amount <= 0) continue
            count += 1
            amount += payment.amount
            days += payment.amount * Math.max(0, diffDays(item.openDay, payment.day))
            if (item.dueDay) {
                dueAmount += payment.amount
                late += payment.amount * diffDays(item.dueDay, payment.day)
            }
        }
    }
    return {
        count,
        days: amount > 0 ? days / amount : null,
        /** Dương = trả trễ hạn, âm = trả sớm. */
        lateDays: dueAmount > 0 ? late / dueAmount : null,
    }
}

/** Nhịp đặt hàng từ các ngày có hoạt động; dưới 6 ngày hoạt động thì chưa kết luận. */
export function orderRhythm(activityDays: string[], today: string) {
    const days = [...new Set(activityDays)].filter((day) => day <= today).sort()
    const lastDay = days.at(-1) ?? null
    const silentDays = lastDay ? diffDays(lastDay, today) : null
    if (days.length < 6) return { typicalGap: null, lastDay, silentDays, isSilent: false }
    const gaps = days.slice(1).map((day, index) => diffDays(days[index], day)).sort((a, b) => a - b)
    const typicalGap = gaps[Math.floor(gaps.length / 2)]
    const longGap = gaps[Math.floor(gaps.length * 0.9)]
    return {
        typicalGap,
        lastDay,
        silentDays,
        // Im lâu hơn hẳn thói quen: quá 2 lần nhịp giữa VÀ quá 90% các lần nghỉ trước đây.
        isSilent: silentDays != null && silentDays > Math.max(typicalGap * 2, longGap, 3),
    }
}

export type VolumeForecast = {
    ok: boolean
    reason: string | null
    weeks: Array<{ qty: number; low: number; high: number }>
    weeklyError: number
}

/**
 * Dự báo sản lượng tuần: mức 8 tuần gần nhất cộng xu hướng 26 tuần, xu hướng tắt dần để không
 * kéo một đợt tăng/giảm ra vô hạn. Khoảng dao động ~80% lấy từ sai lệch quanh xu hướng đó.
 */
export function forecastVolume(weekly: number[], firstDay: string | null, today: string): VolumeForecast {
    const fail = (reason: string): VolumeForecast => ({ ok: false, reason, weeks: [], weeklyError: 0 })
    if (!firstDay || diffDays(firstDay, today) < 26 * 7) return fail('Khách có dữ liệu mua hàng dưới 6 tháng.')
    const recent = weekly.slice(-26)
    const buyingWeeks = recent.filter((value) => value > 0).length
    if (buyingWeeks < 10) return fail(`Khách mua thưa: chỉ ${buyingWeeks} trong 26 tuần gần nhất có lấy hàng.`)

    const n = recent.length
    const xMean = (n - 1) / 2
    const yMean = mean(recent)
    const sxx = sum(recent.map((_, x) => (x - xMean) ** 2))
    const rawSlope = sum(recent.map((y, x) => (x - xMean) * (y - yMean))) / sxx
    const level = mean(recent.slice(-8))
    const cap = level * 0.015
    const slope = Math.max(-cap, Math.min(cap, rawSlope))
    const residuals = recent.map((y, x) => y - (yMean + rawSlope * (x - xMean)))
    const weeklyError = Math.sqrt(sum(residuals.map((r) => r * r)) / Math.max(1, n - 2))

    const damping = 0.92
    let step = 0
    const weeks = Array.from({ length: FUTURE_WEEKS }, (_, index) => {
        step += damping ** (index + 1)
        const qty = Math.max(0, level + slope * step)
        return { qty, low: Math.max(0, qty - 1.28 * weeklyError), high: qty + 1.28 * weeklyError }
    })
    return { ok: true, reason: null, weeks, weeklyError }
}

export type DebtForecast = {
    ok: boolean
    reason: string | null
    weeks: Array<{ debt: number; low: number; high: number }>
    /** Tuần đầu tiên vượt hạn mức; 0 = đang vượt sẵn; null = không vượt trong kỳ dự báo. */
    crossWeek: number | null
}

/**
 * Dự báo công nợ nếu giữ nguyên nhịp: mỗi tuần phát sinh theo sản lượng dự báo, và thu đúng số đã
 * phát sinh trước đó một khoảng bằng thời gian trả bình quân. Nợ đã trễ hơn nhịp đó coi như còn treo.
 */
export function forecastDebt(args: {
    volume: VolumeForecast
    weeklyBilled: number[]
    currentDebt: number
    payDays: number | null
    payCount: number
    unitValue: number | null
    limit: number | null
}): DebtForecast {
    const fail = (reason: string): DebtForecast => ({ ok: false, reason, weeks: [], crossWeek: null })
    if (!args.volume.ok) return fail(args.volume.reason ?? 'Chưa dự báo được sản lượng.')
    if (args.payDays == null || args.payCount < 5) return fail('Chưa đủ lần khách trả tiền để biết nhịp trả.')
    if (!args.unitValue) return fail('Chưa có hóa đơn gần đây để quy sản lượng ra tiền.')

    const lag = Math.max(0, Math.round(args.payDays / 7))
    const last = args.weeklyBilled.length - 1
    const unit = args.unitValue
    const billedAt = (week: number) =>
        week > 0 ? args.volume.weeks[week - 1].qty * unit : last + week >= 0 ? args.weeklyBilled[last + week] : 0

    let debt = args.currentDebt
    let crossWeek = args.limit != null && debt > args.limit ? 0 : null
    const weeks = Array.from({ length: FUTURE_WEEKS }, (_, index) => {
        const week = index + 1
        debt = Math.max(0, debt + billedAt(week) - billedAt(week - lag))
        const error = 1.28 * args.volume.weeklyError * unit * Math.sqrt(Math.min(week, Math.max(1, lag)))
        if (crossWeek == null && args.limit != null && debt > args.limit) crossWeek = week
        return { debt, low: Math.max(0, debt - error), high: debt + error }
    })
    return { ok: true, reason: null, weeks, crossWeek }
}

/** Mặt hàng đổi nhiều nhất giữa hai kỳ, để chỉ ra phần tăng/giảm nằm ở đâu. */
export function productShift(
    rows: Array<{ day: string; productCode: string; qty: number }>,
    splitDay: string,
    fromDay: string,
) {
    const map = new Map<string, { previous: number; current: number }>()
    for (const row of rows) {
        if (row.day <= fromDay) continue
        const item = map.get(row.productCode) ?? { previous: 0, current: 0 }
        if (row.day > splitDay) item.current += row.qty
        else item.previous += row.qty
        map.set(row.productCode, item)
    }
    return [...map.entries()]
        .map(([productCode, value]) => ({ productCode, ...value, change: value.current - value.previous }))
        .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
}
