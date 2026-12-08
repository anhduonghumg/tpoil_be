import { Customer360Service } from './customer-360.service'

/** Phần "cần chú ý", câu nhận định và hạn được lên đơn của màn Khách hàng 360°. */

const service = () => Object.create(Customer360Service.prototype) as any
const quiet = { typicalGap: 5, lastDay: '2026-11-28', silentDays: 2, isSilent: false }
const base = {
    today: '2026-11-30',
    customerStatus: 'Active',
    tradingUntil: '2027-12-31',
    tradingDaysLeft: 396,
    rhythm: quiet,
    lots: [],
    debt: { overdue: 0, oldestOverdueDays: 0, exposure: 5e9, limit: 10e9, due7: 0, planOverdue: 0 },
    pendingReview: 0,
    crossWeek: null,
}
const codes = (args: any) => service().attention({ ...base, ...args }).map((row: any) => `${row.level}:${row.code}`)

describe('Cần chú ý', () => {
    it('khách ổn thì không có gì', () => expect(codes({})).toEqual([]))

    it('việc nặng xếp trước', () => {
        expect(
            codes({
                tradingUntil: null,
                tradingDaysLeft: null,
                pendingReview: 2,
                rhythm: { ...quiet, silentDays: 20, isSilent: true },
                debt: { ...base.debt, overdue: 3e8, oldestOverdueDays: 12, exposure: 11e9 },
                lots: [{ remaining: 10, ageDays: 70, orderNo: 'BH1', salesOrderId: 'so1' }],
            }),
        ).toEqual(['HIGH:CONTRACT', 'HIGH:OVERDUE', 'HIGH:LIMIT', 'MEDIUM:SILENT', 'MEDIUM:REVIEW', 'LOW:LOT'])
    })

    it('sắp hết hạn mức, sắp hết hợp đồng, đến hạn 7 ngày, lịch quá ngày chưa hóa đơn', () => {
        expect(
            codes({ tradingUntil: '2026-12-20', tradingDaysLeft: 20, debt: { ...base.debt, exposure: 9.2e9, due7: 1e8, planOverdue: 2e8 } }),
        ).toEqual(['MEDIUM:CONTRACT', 'MEDIUM:LIMIT', 'MEDIUM:PLAN_OVERDUE', 'MEDIUM:DUE'])
    })

    it('không có quyền công nợ hoặc không đặt hạn mức thì không báo về nợ', () => {
        expect(codes({ debt: null })).toEqual([])
        expect(codes({ debt: { ...base.debt, limit: null, exposure: 99e9 } })).toEqual([])
    })
})

describe('Hạn được lên đơn', () => {
    const contract = (startDate: string, endDate: string, state: string, allowsTrading = true) => ({ startDate, endDate, state, allowsTrading })
    it('nối hợp đồng gia hạn liền kề, bỏ loại không cho mua bán', () => {
        const until = (rows: any[]) => service().tradingUntil(rows, '2026-11-30')
        expect(until([contract('2026-01-01', '2026-12-31', 'Active'), contract('2027-01-01', '2027-12-31', 'Upcoming')])).toBe('2027-12-31')
        expect(until([contract('2026-01-01', '2026-12-31', 'Active'), contract('2027-03-01', '2027-12-31', 'Upcoming')])).toBe('2026-12-31')
        expect(until([contract('2026-01-01', '2026-12-31', 'Active', false)])).toBeNull()
        expect(until([contract('2025-01-01', '2025-12-31', 'Expired')])).toBeNull()
        expect(until([contract('2027-01-01', '2027-12-31', 'Upcoming')])).toBeNull()
    })
})

describe('Câu nhận định', () => {
    const pay = (current: number, previous: number) => ({ current: { count: 5, days: current, lateDays: 0 }, previous: { count: 5, days: previous, lateDays: 0 } })
    const text = (args: any) =>
        service().headline({ change90: 0, attention: [], debt: null, rhythm: quiet, history: 400, crossWeek: null, ...args }).text
    it('ghép xu hướng mua, trả và việc nặng nhất', () => {
        expect(text({ change90: -18, debt: { overdue: 1, pay: pay(57, 31) }, attention: [{ level: 'HIGH', title: 'Nợ quá hạn 3 tỷ' }] })).toBe(
            'Mua giảm 18%, trả chậm hơn 26 ngày, nợ quá hạn 3 tỷ.',
        )
        expect(text({ change90: 2 })).toBe('Mua ổn định.')
        expect(text({ history: 100, change90: null })).toBe('Khách mới, chưa đủ 6 tháng dữ liệu để đánh giá xu hướng.')
        expect(text({ history: 0, change90: null })).toBe('Khách chưa lấy hàng lần nào.')
        expect(text({ crossWeek: 9 })).toBe('Mua ổn định, khoảng 9 tuần nữa có thể vượt hạn mức.')
    })
})
