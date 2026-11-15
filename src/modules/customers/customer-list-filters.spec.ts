import { CustomersService } from './customers.service'
import { CustomerListRole } from './dto/customer-list-query.dto'

it('combines column filters with search and role on the server before pagination and counting', async () => {
    const db: any = {
        party: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(7) },
        $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
    }
    const service = new CustomersService(db, {} as any)
    const result = await service.list({ keyword: 'xăng', code: ' NCC ', name: ' Công ty ', taxCode: ' 0123 ', billingAddress: ' Hà Nội ', role: CustomerListRole.SUPPLIER, status: 'Active', page: 2, pageSize: 20 })
    const where = db.party.findMany.mock.calls[0][0].where
    expect(where).toMatchObject({
        deletedAt: null,
        code: { contains: 'NCC', mode: 'insensitive' },
        name: { contains: 'Công ty', mode: 'insensitive' },
        taxCode: { contains: '0123', mode: 'insensitive' },
        billingAddress: { contains: 'Hà Nội', mode: 'insensitive' },
        roles: { some: { role: 'SUPPLIER', validTo: null } },
        status: 'Active',
    })
    expect(where.OR).toHaveLength(4)
    expect(db.party.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 20, take: 20 }))
    expect(db.party.count).toHaveBeenCalledWith({ where })
    expect(result).toMatchObject({ total: 7, page: 2, pageSize: 20 })
})
