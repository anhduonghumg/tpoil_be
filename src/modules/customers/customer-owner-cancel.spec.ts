import { PrismaService } from 'src/infra/prisma/prisma.service'
import { CustomersService } from './customers.service'
import { PartyMerchantService } from './party-merchant.service'
import { ownersAt } from './customer-owner-history'

describe('hủy dòng lịch sử người phụ trách nhập nhầm', () => {
    const tx = {
        customerOwnerChange: { findFirst: jest.fn(), update: jest.fn() },
        party: { update: jest.fn() },
    }
    const db = { $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)) }
    const service = new CustomersService(db as unknown as PrismaService, {} as PartyMerchantService)

    beforeEach(() => jest.clearAllMocks())

    it('marks the row cancelled with the reason and puts the previous person back as current owner', async () => {
        tx.customerOwnerChange.findFirst
            .mockResolvedValueOnce({ id: 'c2', partyId: 'p1', role: 'ACCOUNTING', source: 'EDIT', cancelledAt: null })
            .mockResolvedValueOnce({ employeeId: 'hien' }) // dòng còn hiệu lực mới nhất
        const result = await service.cancelOwnerChange('p1', 'c2', 'Chọn nhầm người', 'u1')
        expect(tx.customerOwnerChange.update.mock.calls[0][0].data).toMatchObject({ cancelledById: 'u1', cancelReason: 'Chọn nhầm người' })
        expect(tx.customerOwnerChange.findFirst.mock.calls[1][0].where).toMatchObject({ partyId: 'p1', role: 'ACCOUNTING', cancelledAt: null })
        expect(tx.party.update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { accountingOwnerEmpId: 'hien' } })
        expect(result).toEqual({ role: 'ACCOUNTING', currentEmployeeId: 'hien' })
    })

    it('requires a reason and refuses the initial baseline or an already cancelled row', async () => {
        await expect(service.cancelOwnerChange('p1', 'c1', '  ', 'u1')).rejects.toThrow('lý do')
        tx.customerOwnerChange.findFirst.mockResolvedValueOnce({ id: 'c0', role: 'SALES', source: 'BACKFILL', cancelledAt: null })
        await expect(service.cancelOwnerChange('p1', 'c0', 'x', 'u1')).rejects.toThrow('mốc ban đầu')
        tx.customerOwnerChange.findFirst.mockResolvedValueOnce({ id: 'c2', role: 'SALES', source: 'EDIT', cancelledAt: new Date() })
        await expect(service.cancelOwnerChange('p1', 'c2', 'x', 'u1')).rejects.toThrow('đã hủy')
    })

    it('ignores cancelled rows when looking up the owner of a past month', async () => {
        const history = { customerOwnerChange: { findMany: jest.fn().mockResolvedValue([]) } }
        await ownersAt(history as never, ['p1'], new Date('2026-11-30T00:00:00Z'))
        expect(history.customerOwnerChange.findMany.mock.calls[0][0].where).toMatchObject({ cancelledAt: null })
    })
})
