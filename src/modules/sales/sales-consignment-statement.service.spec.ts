import { PrismaService } from 'src/infra/prisma/prisma.service'
import { ConsignmentLedgerService } from './consignment-ledger.service'
import { SalesOrderPrintService } from './sales-order-print.service'
import { SalesPrintTemplatesService } from './print-templates/sales-print-templates.service'
import { SalesConsignmentStatementService } from './sales-consignment-statement.service'
import { renderConsignmentStatementHtml } from './templates/consignment-statement.template'

describe('SalesConsignmentStatementService — bảng kê giao nhận kiêm đối chiếu hàng gửi', () => {
    const db = {
        party: { findUnique: jest.fn() },
        product: { findMany: jest.fn() },
        salesDelivery: { findMany: jest.fn() },
        salesReturn: { findMany: jest.fn() },
        salesOrder: { findMany: jest.fn() },
    }
    const ledger = { events: jest.fn() }
    const service = new SalesConsignmentStatementService(
        db as unknown as PrismaService,
        {} as SalesOrderPrintService,
        ledger as unknown as ConsignmentLedgerService,
        {} as SalesPrintTemplatesService,
    )
    const product = { id: 'p1', name: 'Dầu Diezen 0.05S' }
    const truck = { vehiclePlate: '15C-12345', driverName: 'Nguyễn Văn A', vehicle: null, driver: null, warehouse: { name: 'Kho Hải Linh HP' } }
    const line = (qty: number) => ({ actualQty: qty, orderLine: { product: { name: product.name } } })

    beforeEach(() => {
        jest.resetAllMocks()
        db.party.findUnique.mockResolvedValue({ name: 'CÔNG TY A', taxCode: '0101', billingAddress: 'HP', shippingAddress: null })
        db.product.findMany.mockResolvedValue([product])
        ledger.events.mockResolvedValue([])
        db.salesDelivery.findMany.mockResolvedValue([])
        db.salesReturn.findMany.mockResolvedValue([])
    })

    it('lists retail trips of the month for a retail-only customer, without the consignment part', async () => {
        db.salesDelivery.findMany.mockResolvedValue([
            // 31/10 23:30 giờ VN = 31/10 → ngoài kỳ tháng 11.
            { ...truck, deliveredAt: new Date('2026-10-31T16:30:00Z'), confirmedAt: null, updatedAt: new Date(), salesOrder: { orderNo: 'BH0' }, lines: [line(100)] },
            // 30/11 20:00 UTC = 01/12 giờ VN → ngoài kỳ.
            { ...truck, deliveredAt: new Date('2026-11-30T20:00:00Z'), confirmedAt: null, updatedAt: new Date(), salesOrder: { orderNo: 'BH9' }, lines: [line(100)] },
            { ...truck, deliveredAt: new Date('2026-11-05T02:00:00Z'), confirmedAt: null, updatedAt: new Date(), salesOrder: { orderNo: 'BH2' }, lines: [line(5000), line(0)] },
            { ...truck, deliveredAt: null, confirmedAt: new Date('2026-11-03T02:00:00Z'), updatedAt: new Date(), salesOrder: { orderNo: 'BH1' }, lines: [line(3000)] },
        ])
        db.salesReturn.findMany.mockResolvedValue([
            {
                receivedAt: new Date('2026-11-06T02:00:00Z'),
                confirmedAt: null,
                warehouse: { name: 'Kho Hải Linh HP' },
                salesOrder: { orderNo: 'BH2' },
                delivery: { vehiclePlate: '15C-12345', driverName: 'Nguyễn Văn A' },
                lines: [line(200)],
            },
        ])
        const data = await service.buildData({ customerPartyId: 'c1', month: '2026-11' })
        expect(data.hasConsignment).toBe(false)
        expect(data.deliveries.map((row) => [row.date.toISOString().slice(0, 10), row.orderNo, row.qty, row.driverName])).toEqual([
            ['2026-11-03', 'BH1', 3000, 'Nguyễn Văn A'],
            ['2026-11-05', 'BH2', 5000, 'Nguyễn Văn A'],
            ['2026-11-06', 'BH2', -200, 'Nguyễn Văn A (trả lại)'],
        ])
        // Chỉ lấy chuyến ngoài lệnh rút lô (lệnh rút đã có trong sổ hàng gửi).
        expect(db.salesDelivery.findMany.mock.calls[0][0].where).toMatchObject({ withdrawalRequestId: null, status: 'POSTED', salesOrder: { customerPartyId: 'c1' } })

        const html = renderConsignmentStatementHtml(data)
        expect(html).not.toContain('gửi hàng với số lượng và chủng loại')
        expect(html).toContain('I. Bảng kê chi tiết giao nhận hàng')
        expect(html).toContain('<th>Số đơn</th>')
        expect(html).toContain('BH1')
    })

    it('keeps both parts for a customer with consignment, merging lot draws and retail trips by date', async () => {
        ledger.events.mockResolvedValue([
            { productId: 'p1', productName: product.name, day: '2026-10-20', side: 'PURCHASED', qty: 10000 },
            {
                productId: 'p1',
                productName: product.name,
                day: '2026-11-10',
                side: 'DELIVERED',
                qty: 4000,
                trip: { vehiclePlate: '15C-1', driverName: 'B', warehouseName: 'Kho', isReturn: false, orderNo: 'BL01' },
            },
        ])
        db.salesDelivery.findMany.mockResolvedValue([
            { ...truck, deliveredAt: new Date('2026-11-02T02:00:00Z'), confirmedAt: null, updatedAt: new Date(), salesOrder: { orderNo: 'BH1' }, lines: [line(3000)] },
        ])
        const data = await service.buildData({ customerPartyId: 'c1', month: '2026-11' })
        expect(data.hasConsignment).toBe(true)
        expect(data.summary[0]).toMatchObject({ openingQty: 10000, deliveredQty: 4000, closingQty: 6000 })
        expect(data.deliveries.map((row) => row.orderNo)).toEqual(['BH1', 'BL01'])
        const html = renderConsignmentStatementHtml(data)
        expect(html).toContain('I. Bên A đồng ý cho bên B gửi hàng')
        expect(html).toContain('II. Bảng kê chi tiết giao nhận hàng')
    })

    it('runs the month for lot customers with activity and for customers with only retail trips', async () => {
        db.salesOrder.findMany
            .mockResolvedValueOnce([{ customer: { id: 'lot-idle', code: 'LOT0', name: 'Lô hết hàng' } }])
            .mockResolvedValueOnce([{ customer: { id: 'retail', code: 'LE1', name: 'Khách lẻ' } }])
        const spy = jest.spyOn(service, 'buildData').mockImplementation(async ({ customerPartyId }) => ({
            summary: [],
            deliveries: customerPartyId === 'retail' ? [{ qty: 1 }] : [],
            hasConsignment: false,
        }) as never)
        const result = await service.listForMonth('2026-11')
        spy.mockRestore()
        expect(result.rows.map((row) => [row.customer.code, row.hasConsignment, row.deliveryCount])).toEqual([['LE1', false, 1]])
    })
})
