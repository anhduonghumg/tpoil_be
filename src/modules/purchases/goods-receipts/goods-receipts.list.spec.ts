import { Prisma } from '@prisma/client'
import { GoodsReceiptsService } from './goods-receipts.service'

const warehouse = (id = 'w1') => ({ id, code: id.toUpperCase(), name: `Kho ${id}` })
const supplier = { id: 'supplier-1', code: 'NCC1', name: 'Nhà cung cấp 1' }
const product = { id: 'product-1', code: 'DO', name: 'Dầu DO', uom: 'LITER' }
const line = (qty: number, id = 'line-1', warehouseId = 'w1') => ({
    id, lineNo: 1, actualQty: new Prisma.Decimal(qty), v15Qty: new Prisma.Decimal(qty),
    destinationWarehouseId: warehouseId, destinationWarehouse: warehouse(warehouseId),
    commercialLotPosition: { product }, product,
})
const receipt = (id: string, day: number, status = 'DRAFT') => ({
    id, receiptNo: `GR-${id}`, receiptDate: new Date(`2026-11-${day}T01:00:00Z`), status,
    stockPostedAt: status === 'CONFIRMED' ? new Date() : null,
    supplier, warehouse: warehouse(), lines: [line(10)],
})
const withdrawal = (id: string, day: number, lines = [line(500_000)]) => ({
    id, withdrawalNo: `RUT-${id}`, withdrawalDate: new Date(`2026-11-${day}T02:00:00Z`), status: 'DRAFT',
    purchaseOrderId: 'order-1', note: 'Nhận hàng', destinationWarehouse: warehouse(), lines,
    purchaseOrder: { id: 'order-1', orderNo: 'TM-1', orderType: 'LOT', bizType: 'COMMERCIAL', supplier },
})
function setup(receipts = [receipt('r1', 14)], withdrawals = [withdrawal('d1', 16)]) {
    const select = (rows: any[], dateKey: string) => jest.fn(({ skip = 0, take, where }: any) => Promise.resolve(
        rows.filter((row) => !where.status || typeof where.status !== 'string' || row.status === where.status)
            .sort((a, b) => b[dateKey].getTime() - a[dateKey].getTime() || b.id.localeCompare(a.id)).slice(skip, skip + take),
    ))
    const prisma = {
        goodsReceipt: { findMany: select(receipts, 'receiptDate'), count: jest.fn().mockResolvedValue(receipts.length) },
        commercialLotWithdrawal: { findMany: select(withdrawals, 'withdrawalDate'), count: jest.fn().mockResolvedValue(withdrawals.filter((row) => row.status === 'DRAFT').length) },
        $transaction: jest.fn((queries: Promise<unknown>[]) => Promise.all(queries)),
    }
    return { service: new GoodsReceiptsService(prisma as any, {} as any, {} as any, {} as any, {} as any), prisma }
}

describe('Nhập kho mua hàng: gộp phiếu rút lô chờ xác nhận', () => {
    it('Chờ xác nhận và Tất cả đều gồm phiếu nhập thật và phiếu rút đang chờ', async () => {
        for (const status of ['DRAFT', undefined]) {
            const { service } = setup()
            const result = await service.list({ page: 1, limit: 20, status })
            expect(result.total).toBe(2)
            expect(result.items.map((item) => item.receiptNo)).toEqual(['RUT-d1', 'GR-r1'])
            expect(result.items[0]).toMatchObject({
                id: 'withdrawal:d1', status: 'DRAFT', sourceType: 'COMMERCIAL_LOT_WITHDRAWAL',
                pendingWithdrawal: { id: 'd1', purchaseOrderId: 'order-1' }, posting: null,
            })
            expect(result.items[0].totalActualQty.toString()).toBe('500000')
        }
    })

    it('gộp rồi mới phân trang: không mất/trùng phiếu khi xen kẽ hai nguồn', async () => {
        const { service, prisma } = setup([receipt('r1', 15), receipt('r2', 13)], [withdrawal('d1', 16), withdrawal('d2', 14)])
        const first = await service.list({ page: 1, limit: 2 })
        const second = await service.list({ page: 2, limit: 2 })
        expect(first.items.map((item) => item.id)).toEqual(['withdrawal:d1', 'r1'])
        expect(second.items.map((item) => item.id)).toEqual(['withdrawal:d2', 'r2'])
        expect(first.total).toBe(4)
        expect(second.total).toBe(4)
        expect(prisma.goodsReceipt.findMany.mock.calls[1][0].take).toBe(4)
        expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Array), { isolationLevel: 'RepeatableRead' })
    })

    it.each(['CONFIRMED', 'VOID'])('%s không đọc/gộp phiếu rút chờ và giữ phân trang phiếu nhập', async (status) => {
        const { service, prisma } = setup([receipt('r1', 15, status)])
        const result = await service.list({ page: 1, limit: 20, status })
        expect(result.items.map((item) => item.id)).toEqual(['r1'])
        expect(prisma.commercialLotWithdrawal.findMany).not.toHaveBeenCalled()
        expect(prisma.commercialLotWithdrawal.count).not.toHaveBeenCalled()
    })

    it('áp dụng mọi bộ lọc lên truy vấn phiếu rút trước phân trang, kho/mặt hàng cùng một dòng', async () => {
        const { service, prisma } = setup()
        await service.list({ page: 2, limit: 5, status: 'DRAFT', keyword: 'TM-1', warehouseId: 'w2', productId: 'product-1', supplierCustomerId: 'supplier-1', purchaseOrderId: 'order-1', dateFrom: '2026-11-01', dateTo: '2026-11-16' })
        const query = prisma.commercialLotWithdrawal.findMany.mock.calls[0][0]
        expect(query.take).toBe(10)
        expect(query.where).toMatchObject({
            status: 'DRAFT', purchaseOrderId: 'order-1',
            purchaseOrder: { bizType: 'COMMERCIAL', orderType: 'LOT', supplierCustomerId: 'supplier-1', status: { in: ['APPROVED', 'IN_PROGRESS'] } },
            withdrawalDate: { gte: new Date('2026-11-01'), lte: new Date('2026-11-16T23:59:59.999Z') },
            lines: { some: { destinationWarehouseId: 'w2', commercialLotPosition: { productId: 'product-1' } } },
        })
        expect(query.where.OR).toEqual(expect.arrayContaining([
            { withdrawalNo: { contains: 'TM-1', mode: 'insensitive' } },
            { purchaseOrder: { orderNo: { contains: 'TM-1', mode: 'insensitive' } } },
            { purchaseOrder: { supplier: { code: { contains: 'TM-1', mode: 'insensitive' } } } },
            { purchaseOrder: { supplier: { name: { contains: 'TM-1', mode: 'insensitive' } } } },
        ]))
    })

    it('một phiếu nhiều kho chỉ hiện một lần và giữ đủ dòng để xác nhận toàn phiếu', async () => {
        const { service } = setup([], [withdrawal('d1', 16, [line(100.125), line(200.5, 'line-2', 'w2')])])
        const result = await service.list({ page: 1, limit: 20, status: 'DRAFT' })
        expect(result.total).toBe(1)
        expect(result.items[0].destinationWarehouses.map((item: any) => item.id)).toEqual(['w1', 'w2'])
        expect(result.items[0].lines).toHaveLength(2)
        expect(result.items[0].totalActualQty.toString()).toBe('300.625')
        expect(result.items[0].lines[1].destinationWarehouse.id).toBe('w2')
    })

    it('số đếm không phụ thuộc page size; không có phiếu rút vẫn giữ danh sách cũ', async () => {
        const { service } = setup([receipt('r1', 15), receipt('r2', 14)], [])
        const result = await service.list({ page: 1, limit: 1, status: 'DRAFT' })
        expect(result.total).toBe(2)
        expect(result.items).toHaveLength(1)
        expect(result.items[0].id).toBe('r1')
    })

    it('phiếu rút đã xác nhận không hiện thêm dòng chờ khi đã có phiếu nhập thật', async () => {
        const row = withdrawal('d1', 16)
        row.status = 'CONFIRMED'
        const { service } = setup([receipt('r1', 16, 'CONFIRMED')], [row])
        const result = await service.list({ page: 1, limit: 20 })
        expect(result.total).toBe(1)
        expect(result.items.map((item) => item.id)).toEqual(['r1'])
    })
})
