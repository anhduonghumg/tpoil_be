import { Prisma } from '@prisma/client'
import { GoodsReceiptsService } from './goods-receipts.service'

/**
 * Thẻ kho lọc theo NGÀY NGHIỆP VỤ Việt Nam (UTC+7) và tồn cuối kỳ tính từ toàn bộ phát sinh
 * trong kỳ, không phụ thuộc giới hạn 1.000 dòng hiển thị.
 */

const D = (value: number) => new Prisma.Decimal(value)

function makeService(options: { opening: number; periodTotal: number; rows: number }) {
    const aggregate = jest
        .fn()
        // Lần 1: số dư đầu kỳ; lần 2: tổng phát sinh trong kỳ.
        .mockResolvedValueOnce({ _sum: { actualQtyDelta: D(options.opening), v15QtyDelta: null } })
        .mockResolvedValueOnce({ _sum: { actualQtyDelta: D(options.periodTotal), v15QtyDelta: null } })
    const findMany = jest.fn().mockResolvedValue(
        Array.from({ length: options.rows }, (_, index) => ({
            id: `e${index}`,
            actualQtyDelta: D(1),
            v15QtyDelta: null,
            posting: { postingNo: `P${index}` },
        })),
    )
    const prisma: any = { inventoryLedgerEntry: { aggregate, findMany } }
    const service = new GoodsReceiptsService(prisma, {} as any, {} as any, {} as any, {} as any)
    return { service, aggregate, findMany }
}

describe('GoodsReceiptsService.stockCard', () => {
    const query = { warehouseId: 'w1', productId: 'p1', dateFrom: '2026-10-13', dateTo: '2026-10-13' }

    it('ngày 13/10 là từ 12/10 17:00 UTC đến trước 13/10 17:00 UTC', async () => {
        const { service, aggregate, findMany } = makeService({ opening: 0, periodTotal: 0, rows: 0 })

        await service.stockCard(query as any)

        const openingWhere = aggregate.mock.calls[0][0].where
        expect(openingWhere.effectiveAt).toEqual({ lt: new Date('2026-10-12T17:00:00.000Z') })
        expect(findMany.mock.calls[0][0].where.effectiveAt).toEqual({
            gte: new Date('2026-10-12T17:00:00.000Z'),
            lt: new Date('2026-10-13T17:00:00.000Z'),
        })
    })

    it('tồn cuối kỳ lấy từ tổng phát sinh cả kỳ kể cả khi danh sách bị cắt ở 1.000 dòng', async () => {
        // Kỳ có 2.500 lít phát sinh nhưng chỉ tải được 1.000 dòng (mỗi dòng 1 lít).
        const { service } = makeService({ opening: 500, periodTotal: 2500, rows: 1000 })

        const result = await service.stockCard(query as any)

        expect(result.truncated).toBe(true)
        expect(result.items[999].runningActualQty.toNumber()).toBe(1500)
        expect(new Prisma.Decimal(result.endingActualQty).toNumber()).toBe(3000)
    })
})
