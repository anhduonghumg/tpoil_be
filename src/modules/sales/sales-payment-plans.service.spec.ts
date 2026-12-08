import { Prisma } from '@prisma/client'
import { SalesPaymentPlansService } from './sales-payment-plans.service'

/** Màn Kế hoạch thanh toán: số tiền từng đợt, đã thu và trạng thái phải khớp hóa đơn/công nợ. */

const D = (value: number | string) => new Prisma.Decimal(value)
const date = (value: string) => new Date(`${value}T00:00:00.000Z`)

const order = (overrides: any = {}) => ({
    id: 'so1',
    orderNo: 'BH1',
    orderDate: date('2026-11-20'),
    status: 'CONFIRMED',
    lotInvoiceMode: 'ON_WITHDRAWAL',
    customer: { id: 'c1', code: 'KH01', name: 'Khách 01', accountingOwnerEmp: null },
    // 1.000 × 19.500 = 19.500.000 chưa thuế; VAT 10% → 21.450.000.
    lines: [
        {
            orderedActualQty: D(1000),
            unitPrice: D(20000),
            discountAmount: D(500),
            taxRate: D('0.1'),
            vatRate: null,
            lotPosition: { totalQty: D(1000), adjustedQty: D(0) },
        },
    ],
    paymentPlans: [
        { id: 'p1', dueDate: date('2026-11-25'), percent: D(60), amount: null, note: null },
        { id: 'p2', dueDate: date('2026-12-02'), percent: D(30), amount: null, note: null },
        { id: 'p3', dueDate: date('2026-12-30'), percent: D(10), amount: null, note: null },
    ],
    ...overrides,
})

const item = (installmentNo: number, dueDate: string, outstanding: number, collected: number, viaWithdrawal = true) => ({
    installmentNo,
    dueDate: date(dueDate),
    outstandingAmount: D(outstanding),
    salesInvoice: viaWithdrawal
        ? { salesOrderId: null, withdrawalRequest: { salesOrderId: 'so1' } }
        : { salesOrderId: 'so1', withdrawalRequest: null },
    allocations: collected ? [{ amountInItemCurrency: D(collected) }] : [],
})

function setup(orders: any[], items: any[] = []) {
    const prisma = {
        salesOrder: { findMany: jest.fn().mockResolvedValue(orders) },
        receivableOpenItem: { findMany: jest.fn().mockResolvedValue(items) },
        invoiceProviderConfig: { findFirst: jest.fn().mockResolvedValue(null) },
    }
    return { service: new SalesPaymentPlansService(prisma as any), prisma }
}

beforeAll(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
    jest.setSystemTime(new Date('2026-11-30T05:00:00Z'))
})
afterAll(() => jest.useRealTimers())

describe('SalesPaymentPlansService.list', () => {
    it('chưa có hóa đơn: số dự kiến gồm VAT, trạng thái theo hạn', async () => {
        const { service } = setup([order()])
        const result = await service.list({})
        expect(result.items.map((row) => [row.id, row.status, row.expectedAmount, row.invoiceState])).toEqual([
            ['p1', 'OVERDUE', '12870000', 'NONE'],
            ['p2', 'DUE_SOON', '6435000', 'NONE'],
            ['p3', 'UPCOMING', '2145000', 'NONE'],
        ])
        expect(result.counts).toEqual({ ALL: 3, OVERDUE: 1, DUE_SOON: 1, UPCOMING: 1, PAID: 0 })
        expect(result.totals).toEqual({ expectedAmount: '21450000', collectedAmount: '0', remainingAmount: '21450000' })
    })

    it('xuất theo tiến độ: cộng các lần rút, đợt thu đủ chuyển PAID và xuống cuối', async () => {
        const { service } = setup(
            [order()],
            [item(1, '2026-11-25', 0, 6_435_000), item(1, '2026-11-25', 0, 6_435_000), item(2, '2026-12-02', 3_217_500, 0)],
        )
        const result = await service.list({})
        expect(result.items.map((row) => row.id)).toEqual(['p2', 'p3', 'p1'])
        expect(result.items[0]).toMatchObject({ invoiceState: 'PARTIAL', invoicedAmount: '3217500', remainingAmount: '6435000' })
        expect(result.items[2]).toMatchObject({ status: 'PAID', collectedAmount: '12870000', remainingAmount: '0', invoiceState: 'FULL' })
    })

    it('xuất một hóa đơn cho cả lô: số phải thu lấy theo hóa đơn, không theo dự kiến', async () => {
        const { service } = setup(
            [order({ lotInvoiceMode: 'ON_CONFIRMATION' })],
            [item(1, '2026-11-25', 12_000_000, 0, false), item(2, '2026-12-02', 6_000_000, 0, false), item(3, '2026-12-30', 2_000_000, 0, false)],
        )
        const result = await service.list({})
        expect(result.totals.expectedAmount).toBe('20000000')
        expect(result.items.every((row) => row.invoiceState === 'FULL')).toBe(true)
    })

    it('khoản phải thu mang số đợt khác thì dò theo hạn, không khớp thì vào đợt cuối', async () => {
        const { service } = setup(
            [order()],
            [item(7, '2026-12-02', 0, 1_000_000), item(1, '2027-01-15', 0, 500_000)],
        )
        const byId = new Map((await service.list({})).items.map((row) => [row.id, row.collectedAmount]))
        expect(byId.get('p1')).toBe('0')
        expect(byId.get('p2')).toBe('1000000')
        expect(byId.get('p3')).toBe('500000')
    })

    it('lô đã điều chỉnh giảm: phần giảm không còn phải thu', async () => {
        const base = order()
        base.lines[0].lotPosition.adjustedQty = D(500)
        const { service } = setup([base])
        expect((await service.list({})).totals.expectedAmount).toBe('10725000')
    })

    it('lọc trạng thái và khoảng hạn trên toàn bộ dữ liệu rồi mới phân trang', async () => {
        const { service } = setup([order()])
        const filtered = await service.list({ dueFrom: '2026-12-01', page: 2, limit: 1 })
        expect(filtered.total).toBe(2)
        expect(filtered.items.map((row) => row.id)).toEqual(['p3'])
        expect(filtered.counts.ALL).toBe(2)
        expect((await service.list({ status: 'OVERDUE' })).items.map((row) => row.id)).toEqual(['p1'])
    })

    it('chỉ lấy đơn lô đã duyệt; không có đơn thì không truy vấn công nợ', async () => {
        const { service, prisma } = setup([])
        expect(await service.list({ keyword: ' BH ' })).toMatchObject({ items: [], total: 0 })
        const where = prisma.salesOrder.findMany.mock.calls[0][0].where
        expect(where.kind).toBe('LOT')
        expect(where.status.notIn).toEqual(['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'CANCELLED'])
        expect(where.OR[0]).toEqual({ orderNo: { contains: 'BH', mode: 'insensitive' } })
        expect(prisma.receivableOpenItem.findMany).not.toHaveBeenCalled()
    })
})
