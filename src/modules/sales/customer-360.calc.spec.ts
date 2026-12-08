import {
    addDays,
    bucketWeekly,
    debtSeries,
    forecastDebt,
    forecastVolume,
    FUTURE_WEEKS,
    LedgerItem,
    orderRhythm,
    PAST_WEEKS,
    payStats,
    productShift,
    weekEnds,
    weekIndex,
} from './customer-360.calc'

const today = '2026-11-30'
const item = (overrides: Partial<LedgerItem>): LedgerItem => ({
    openDay: '2026-10-01',
    dueDay: '2026-10-31',
    isOpeningBalance: false,
    entries: [],
    payments: [],
    ...overrides,
})

describe('tuần', () => {
    it('tuần cuối gồm đúng 7 ngày tới hôm nay', () => {
        expect(weekEnds(today)).toHaveLength(PAST_WEEKS + 1)
        expect(weekIndex(today, today)).toBe(PAST_WEEKS)
        expect(weekIndex('2026-11-24', today)).toBe(PAST_WEEKS)
        expect(weekIndex('2026-11-23', today)).toBe(PAST_WEEKS - 1)
        expect(weekIndex('2026-12-01', today)).toBeNull()
        expect(weekIndex('2024-01-01', today)).toBeNull()
    })

    it('gom hàng trả lại là số âm', () => {
        const weekly = bucketWeekly([{ day: today, value: 100 }, { day: today, value: -30 }], today)
        expect(weekly[PAST_WEEKS]).toBe(70)
    })
})

describe('công nợ', () => {
    it('dựng lại dư nợ theo sổ; đúng ngày đến hạn chưa quá hạn', () => {
        const rows = debtSeries(
            [item({ dueDay: '2026-10-31', entries: [{ day: '2026-10-01', amount: 100 }, { day: '2026-11-10', amount: -60 }] })],
            ['2026-09-30', '2026-10-31', '2026-11-05', '2026-11-30'],
        )
        expect(rows).toEqual([
            { debt: 0, overdue: 0 },
            { debt: 100, overdue: 0 },
            { debt: 100, overdue: 100 },
            { debt: 40, overdue: 40 },
        ])
    })

    it('ngày trả bình quân theo tiền, bỏ số dư đầu kỳ', () => {
        const stats = payStats(
            [
                item({ payments: [{ day: '2026-10-31', amount: 300 }, { day: '2026-11-30', amount: 100 }] }),
                item({ isOpeningBalance: true, payments: [{ day: '2026-11-30', amount: 9999 }] }),
            ],
            '2026-09-01',
            today,
        )
        expect(stats.count).toBe(2)
        expect(stats.days).toBeCloseTo((300 * 30 + 100 * 60) / 400)
        expect(stats.lateDays).toBeCloseTo((300 * 0 + 100 * 30) / 400)
        expect(payStats([], '2026-09-01', today)).toEqual({ count: 0, days: null, lateDays: null })
    })
})

describe('nhịp đặt hàng', () => {
    const every5 = Array.from({ length: 10 }, (_, index) => addDays('2026-10-01', index * 5))
    it('im lâu hơn hẳn thói quen mới báo', () => {
        expect(orderRhythm(every5, '2026-11-20')).toMatchObject({ typicalGap: 5, silentDays: 5, isSilent: false })
        expect(orderRhythm(every5, today)).toMatchObject({ silentDays: 15, isSilent: true })
    })
    it('ít hoạt động thì không kết luận', () => {
        expect(orderRhythm(['2026-01-01', '2026-02-01'], today)).toMatchObject({ typicalGap: null, isSilent: false })
        expect(orderRhythm([], today)).toEqual({ typicalGap: null, lastDay: null, silentDays: null, isSilent: false })
    })
})

describe('dự báo', () => {
    const flat = new Array(PAST_WEEKS + 1).fill(100)
    it('mua đều thì đi ngang, không dao động', () => {
        const forecast = forecastVolume(flat, '2025-01-01', today)
        expect(forecast.ok).toBe(true)
        expect(forecast.weeks).toHaveLength(FUTURE_WEEKS)
        expect(forecast.weeks.at(-1)!.qty).toBeCloseTo(100)
        expect(forecast.weeklyError).toBeCloseTo(0)
    })

    it('xu hướng giảm tắt dần, không kéo về 0', () => {
        const falling = flat.map((value, index) => value - Math.max(0, index - 26) * 2)
        const forecast = forecastVolume(falling, '2025-01-01', today)
        expect(forecast.weeks[0].qty).toBeLessThan(falling.slice(-8).reduce((a, b) => a + b, 0) / 8)
        expect(forecast.weeks.at(-1)!.qty).toBeGreaterThan(30)
    })

    it('khách mới hoặc mua thưa: nói thẳng chưa đủ dữ liệu', () => {
        expect(forecastVolume(flat, '2026-10-01', today)).toMatchObject({ ok: false })
        const sparse = new Array(PAST_WEEKS + 1).fill(0)
        sparse[50] = 500
        expect(forecastVolume(sparse, '2025-01-01', today).reason).toContain('1 trong 26 tuần')
        expect(forecastVolume(flat, null, today).ok).toBe(false)
    })

    it('mua đều, trả đều: nợ đi ngang; chưa đủ lần trả thì không dự báo', () => {
        const base = {
            volume: forecastVolume(flat, '2025-01-01', today),
            weeklyBilled: flat.map((qty) => qty * 20),
            currentDebt: 8000,
            payDays: 28,
            payCount: 10,
            unitValue: 20,
            limit: 10000,
        }
        const steady = forecastDebt(base)
        expect(steady.weeks.at(-1)!.debt).toBeCloseTo(8000)
        expect(steady.crossWeek).toBeNull()
        expect(forecastDebt({ ...base, limit: 5000 }).crossWeek).toBe(0)
        expect(forecastDebt({ ...base, payCount: 2 })).toMatchObject({ ok: false, weeks: [] })
        expect(forecastDebt({ ...base, unitValue: null }).ok).toBe(false)
    })

    it('mua tăng: chỉ ra tuần vượt hạn mức', () => {
        const rising = flat.map((value, index) => value + Math.max(0, index - 26) * 1.2)
        const forecast = forecastDebt({
            volume: forecastVolume(rising, '2025-01-01', today),
            weeklyBilled: rising.map((qty) => qty * 20),
            currentDebt: 10000,
            payDays: 35,
            payCount: 10,
            unitValue: 20,
            limit: 10300,
        })
        expect(forecast.crossWeek).toBeGreaterThan(0)
        expect(forecast.weeks[0].high).toBeGreaterThanOrEqual(forecast.weeks[0].debt)
    })
})

it('chỉ ra mặt hàng thay đổi nhiều nhất giữa hai kỳ', () => {
    const rows = [
        { day: '2026-07-01', productCode: 'DO', qty: 100 },
        { day: '2026-10-01', productCode: 'DO', qty: 40 },
        { day: '2026-10-01', productCode: 'E5', qty: 10 },
        { day: '2025-01-01', productCode: 'DO', qty: 999 },
    ]
    expect(productShift(rows, '2026-09-01', '2026-06-01')[0]).toEqual({ productCode: 'DO', previous: 100, current: 40, change: -60 })
})
