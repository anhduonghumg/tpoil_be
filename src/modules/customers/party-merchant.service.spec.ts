import { PartyRoleType } from '@prisma/client'
import { PartyMerchantService } from './party-merchant.service'

const TYPES: Record<string, { id: string; code: string; name: string; canSell: boolean; canBuy: boolean; isActive: boolean }> = {
    TNPP: { id: 't-pp', code: 'TNPP', name: 'Thương nhân phân phối', canSell: true, canBuy: true, isActive: true },
    TNDL: { id: 't-dl', code: 'TNDL', name: 'Thương nhân đại lý', canSell: true, canBuy: false, isActive: true },
    CU: { id: 't-cu', code: 'CU', name: 'Loại cũ', canSell: true, canBuy: false, isActive: false },
}
const day = (value: string) => new Date(`${value}T00:00:00.000Z`)

describe('PartyMerchantService.setMerchantRole', () => {
    function setup(open: Array<{ id: string; role: PartyRoleType; validFrom: Date; merchantTypeId?: string }>) {
        const byId = Object.fromEntries(Object.values(TYPES).map((type) => [type.id, type]))
        const db: any = {
            merchantType: { findUnique: jest.fn(({ where }) => Promise.resolve(TYPES[where.code] ?? null)) },
            partyRole: {
                findMany: jest.fn().mockResolvedValue(open.map((row) => ({ merchantTypeId: null, ...row, merchantType: row.merchantTypeId ? byId[row.merchantTypeId] : null }))),
                update: jest.fn().mockResolvedValue({}),
                upsert: jest.fn().mockResolvedValue({}),
            },
        }
        return { service: new PartyMerchantService(db), db }
    }

    it('opens a new period on a later day: closes TNPP and its supplier role, keeps the customer role', async () => {
        const { service, db } = setup([
            { id: 'm1', role: PartyRoleType.MERCHANT, validFrom: day('2026-01-01'), merchantTypeId: 't-pp' },
            { id: 'c1', role: PartyRoleType.CUSTOMER, validFrom: day('2026-01-01') },
            { id: 's1', role: PartyRoleType.SUPPLIER, validFrom: day('2026-01-01') },
        ])
        await service.setMerchantRole('p1', 'tndl', day('2026-06-01'), db)
        expect(db.partyRole.update.mock.calls.map(([arg]: any) => [arg.where.id, arg.data.validTo])).toEqual([
            ['m1', day('2026-05-31')],
            ['s1', day('2026-05-31')],
        ])
        expect(db.partyRole.upsert).toHaveBeenCalledTimes(1)
        expect(db.partyRole.upsert.mock.calls[0][0].create).toEqual({ partyId: 'p1', role: PartyRoleType.MERCHANT, merchantTypeId: 't-dl', validFrom: day('2026-06-01') })
    })

    it('corrects the type in place when changed on the day the period started', async () => {
        const { service, db } = setup([
            { id: 'm1', role: PartyRoleType.MERCHANT, validFrom: day('2026-06-01'), merchantTypeId: 't-dl' },
            { id: 'c1', role: PartyRoleType.CUSTOMER, validFrom: day('2026-06-01') },
        ])
        await service.setMerchantRole('p1', 'TNPP', day('2026-06-01'), db)
        expect(db.partyRole.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { merchantTypeId: 't-pp' } })
        // TNPP mua được nữa: mở thêm vai trò nhà cung cấp, không mở dòng MERCHANT thứ hai.
        expect(db.partyRole.upsert.mock.calls.map(([arg]: any) => arg.create.role)).toEqual([PartyRoleType.SUPPLIER])
    })

    it('rejects unknown or discontinued types', async () => {
        const { service, db } = setup([])
        await expect(service.setMerchantRole('p1', 'XYZ', day('2026-06-01'), db)).rejects.toThrow('không có trong danh mục')
        await expect(service.setMerchantRole('p1', 'CU', day('2026-06-01'), db)).rejects.toThrow('đã ngưng dùng')
    })
})
