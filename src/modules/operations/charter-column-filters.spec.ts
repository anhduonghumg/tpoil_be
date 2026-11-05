import { ShipCharterService } from './ship-charter.service'

describe('ship charter column filters', () => {
    const model = () => ({ findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(43) })
    const prisma = {
        shipCharterContract: model(),
        shipCharterAppendix: model(),
        shipFreightRate: model(),
        $transaction: jest.fn(async (queries: Promise<unknown>[]) => Promise.all(queries)),
    }
    const service = new ShipCharterService(prisma as any, {} as any, {} as any)

    beforeEach(() => jest.clearAllMocks())

    it('combines contract number and owner with the existing status and keyword before pagination', async () => {
        const result = await service.listContracts({ page: 2, pageSize: 10, keyword: 'oil', status: 'ACTIVE', contractNo: ' HD ', ownerName: ' Company ' })
        const args = prisma.shipCharterContract.findMany.mock.calls[0][0]
        expect(args.where).toMatchObject({
            status: 'ACTIVE',
            contractNo: { contains: 'HD', mode: 'insensitive' },
            owner: { name: { contains: 'Company', mode: 'insensitive' } },
            OR: expect.any(Array),
        })
        expect(args).toMatchObject({ skip: 10, take: 10 })
        expect(prisma.shipCharterContract.count).toHaveBeenCalledWith({ where: args.where })
        expect(result.total).toBe(43)
    })

    it('combines appendix and related contract and vessel filters', async () => {
        await service.listAppendices({ page: 1, pageSize: 20, keyword: 'PL', appendixNo: '02', contractNo: 'HD', vesselName: 'Sea' })
        const where = prisma.shipCharterAppendix.findMany.mock.calls[0][0].where
        expect(where).toMatchObject({
            AND: [
                { appendixNo: { contains: 'PL', mode: 'insensitive' } },
                { appendixNo: { contains: '02', mode: 'insensitive' } },
            ],
            contract: { contractNo: { contains: 'HD', mode: 'insensitive' } },
            vessel: { name: { contains: 'Sea', mode: 'insensitive' } },
        })
        expect(prisma.shipCharterAppendix.count).toHaveBeenCalledWith({ where })
    })

    it('combines route, owner and rate code with the existing search', async () => {
        await service.listFreightRates({ page: 1, pageSize: 20, keyword: 'diesel', rateCode: 'R1', routeName: 'Hai Phong', ownerName: 'Sea' })
        const where = prisma.shipFreightRate.findMany.mock.calls[0][0].where
        expect(where).toMatchObject({
            rateCode: { contains: 'R1', mode: 'insensitive' },
            owner: { name: { contains: 'Sea', mode: 'insensitive' } },
            AND: [{ OR: [
                { routeName: { contains: 'Hai Phong', mode: 'insensitive' } },
                { loadingPort: { contains: 'Hai Phong', mode: 'insensitive' } },
                { dischargePort: { contains: 'Hai Phong', mode: 'insensitive' } },
            ] }],
            OR: expect.any(Array),
        })
        expect(prisma.shipFreightRate.count).toHaveBeenCalledWith({ where })
    })
})
