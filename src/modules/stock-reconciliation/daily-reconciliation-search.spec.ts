import { BadRequestException } from '@nestjs/common'
import { DailyReconciliationService } from './daily-reconciliation.service'

describe('daily reconciliation search', () => {
    const prisma = {
        dailyStockReconciliation: { findMany: jest.fn().mockResolvedValue([{ id: 'row-21' }]), count: jest.fn() },
        $transaction: jest.fn(async (queries: Promise<unknown>[]) => Promise.all(queries)),
    }
    const scope = { allowedWarehouseIds: jest.fn().mockReturnValue(['warehouse-allowed']) }
    const service = new DailyReconciliationService(prisma as any, scope as any)
    const actor = { userId: 'u', permissions: [], scopes: [] }

    beforeEach(() => {
        jest.clearAllMocks()
        prisma.dailyStockReconciliation.count.mockReset()
        prisma.dailyStockReconciliation.count.mockResolvedValueOnce(12).mockResolvedValueOnce(8).mockResolvedValueOnce(5).mockResolvedValueOnce(25)
    })

    it('applies warehouse scope and all search filters before pagination and counts', async () => {
        const result = await service.search(actor, { page: 2, pageSize: 20, tab: 'READY', keyword: 'xăng', warehouse: 'K01', supplier: 'NCC', from: '2026-01-01', to: '2026-01-31', mode: 'TP' })
        const list = prisma.dailyStockReconciliation.findMany.mock.calls[0][0]
        const base = list.where.AND[0]
        expect(list).toMatchObject({ skip: 20, take: 20, where: { AND: [expect.any(Object), { status: 'DRAFT', pendingRows: 0 }] } })
        expect(base.AND).toEqual(expect.arrayContaining([
            { warehouseId: { in: ['warehouse-allowed'] } },
            { mode: 'TP' }, { dateTo: { gte: '2026-01-01' } }, { dateFrom: { lte: '2026-01-31' } },
            expect.objectContaining({ warehouse: expect.any(Object) }), expect.objectContaining({ supplier: expect.any(Object) }),
        ]))
        expect(prisma.dailyStockReconciliation.count).toHaveBeenCalledTimes(4)
        for (const [args] of prisma.dailyStockReconciliation.count.mock.calls) expect(args.where.AND[0]).toEqual(base)
        expect(result).toMatchObject({ total: 8, counts: { TODO: 12, READY: 8, CLOSED: 5, ALL: 25 }, page: 2, pageSize: 20 })
    })

    it('rejects an inverted date range', async () => {
        await expect(service.search(actor, { page: 1, pageSize: 20, from: '2026-02-01', to: '2026-01-01' })).rejects.toBeInstanceOf(BadRequestException)
        expect(prisma.dailyStockReconciliation.findMany).not.toHaveBeenCalled()
    })

    it('keeps an empty warehouse scope restrictive in both the list and counts', async () => {
        scope.allowedWarehouseIds.mockReturnValueOnce([])
        await service.search(actor, { page: 1, pageSize: 20, tab: 'ALL' })
        const base = prisma.dailyStockReconciliation.findMany.mock.calls[0][0].where.AND[0]
        expect(base.AND).toContainEqual({ warehouseId: { in: [] } })
        for (const [args] of prisma.dailyStockReconciliation.count.mock.calls) expect(args.where.AND[0]).toEqual(base)
    })
})
