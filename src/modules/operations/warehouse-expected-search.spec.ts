import { WarehouseOperationsService } from './warehouse-operations.service'

describe('WarehouseOperationsService.listExpected search', () => {
    function setup() {
        const prisma = {
            expectedSupply: {
                findMany: jest.fn((_query: any) => Promise.resolve([])),
                count: jest.fn((_query: any) => Promise.resolve(27)),
            },
            $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
        }
        const service = new WarehouseOperationsService(prisma as any, {} as any, {} as any, {} as any)
        return { service, prisma }
    }

    it('searches source, product and destination with status before pagination and counts the same matches', async () => {
        const { service, prisma } = setup()
        const result = await service.listExpected({ page: 2, pageSize: 20, keyword: '  Nghi Sơn  ', status: 'PARTIALLY_RECEIVED' })
        const find = prisma.expectedSupply.findMany.mock.calls[0][0]
        const contains = { contains: 'Nghi Sơn', mode: 'insensitive' }
        expect(find).toMatchObject({ skip: 20, take: 20, where: {
            status: 'PARTIALLY_FULFILLED',
            OR: [
                { expectedNo: contains },
                { product: { name: contains } },
                { product: { code: contains } },
                { warehouse: { name: contains } },
                { warehouse: { code: contains } },
                { warehouseArea: { name: contains } },
                { warehouseArea: { code: contains } },
            ],
        } })
        expect(prisma.expectedSupply.count).toHaveBeenCalledWith({ where: find.where })
        expect(result).toMatchObject({ total: 27, page: 2, pageSize: 20 })
    })

    it.each([undefined, '', '   '])('clears the search when keyword is %p', async (keyword) => {
        const { service, prisma } = setup()
        await service.listExpected({ page: 1, pageSize: 20, keyword })
        expect(prisma.expectedSupply.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }))
        expect(prisma.expectedSupply.count).toHaveBeenCalledWith({ where: {} })
    })
})
