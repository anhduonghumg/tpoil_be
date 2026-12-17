import { ownerEffectiveDates, ownersAt, ownersEffectiveFrom, recordOwnerChanges, vnToday } from './customer-owner-history'

describe('customer owner history', () => {
    const db = { customerOwnerChange: { createMany: jest.fn(), findMany: jest.fn() } }
    const none = { salesOwnerEmpId: null, accountingOwnerEmpId: null, documentOwnerEmpId: null, legalOwnerEmpId: null, managerOwnerEmpId: null }

    beforeEach(() => jest.clearAllMocks())

    it('records only the roles whose person changed, with the effective date', async () => {
        const count = await recordOwnerChanges(db as never, {
            partyId: 'p1',
            before: { ...none, salesOwnerEmpId: 'linh', accountingOwnerEmpId: 'hien' },
            after: { ...none, salesOwnerEmpId: 'linh', accountingOwnerEmpId: 'huong' },
            effectiveFrom: new Date('2026-09-01T00:00:00Z'),
            source: 'EDIT',
            changedById: 'u1',
        })
        expect(count).toBe(1)
        expect(db.customerOwnerChange.createMany.mock.calls[0][0].data).toEqual([
            expect.objectContaining({ role: 'ACCOUNTING', employeeId: 'huong', previousEmployeeId: 'hien', source: 'EDIT', changedById: 'u1' }),
        ])
    })

    it('uses each role’s own effective date when several owners change at once', async () => {
        await recordOwnerChanges(db as never, {
            partyId: 'p1',
            before: { ...none, salesOwnerEmpId: 'linh', accountingOwnerEmpId: 'hien', documentOwnerEmpId: 'hue' },
            after: { ...none, salesOwnerEmpId: 'son', accountingOwnerEmpId: 'huong', documentOwnerEmpId: 'quynh' },
            effectiveFrom: ownerEffectiveDates({ SALES: '2026-10-01', ACCOUNTING: '2026-11-15' }, null),
            source: 'EDIT',
        })
        const rows = db.customerOwnerChange.createMany.mock.calls[0][0].data as { role: string; effectiveFrom: Date }[]
        const day = (role: string) => rows.find((row) => row.role === role)!.effectiveFrom.toISOString().slice(0, 10)
        expect(day('SALES')).toBe('2026-10-01')
        expect(day('ACCOUNTING')).toBe('2026-11-15')
        expect(day('DOCUMENT')).toBe(vnToday().toISOString().slice(0, 10))
    })

    it('records the initial owners of a new customer and skips empty roles', async () => {
        await recordOwnerChanges(db as never, { partyId: 'p1', before: null, after: { ...none, salesOwnerEmpId: 'linh' }, effectiveFrom: vnToday(), source: 'CREATE' })
        expect(db.customerOwnerChange.createMany.mock.calls[0][0].data).toHaveLength(1)
        await recordOwnerChanges(db as never, { partyId: 'p1', before: none, after: none, effectiveFrom: vnToday(), source: 'EDIT' })
        expect(db.customerOwnerChange.createMany).toHaveBeenCalledTimes(1)
    })

    it('resolves the latest change on or before the date, per role (a cleared role stays empty)', async () => {
        db.customerOwnerChange.findMany.mockResolvedValue([
            { partyId: 'p1', role: 'ACCOUNTING', employeeId: 'hien' },
            { partyId: 'p1', role: 'ACCOUNTING', employeeId: 'huong' },
            { partyId: 'p1', role: 'DOCUMENT', employeeId: null },
        ])
        const owners = await ownersAt(db as never, ['p1'], new Date('2026-10-31T00:00:00Z'))
        expect(owners.get('p1')).toEqual({ ACCOUNTING: 'huong', DOCUMENT: null })
        expect(db.customerOwnerChange.findMany.mock.calls[0][0]).toMatchObject({ where: { effectiveFrom: { lte: new Date('2026-10-31T00:00:00Z') } }, orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }] })
    })

    it('rejects an invalid or future effective date', () => {
        expect(ownersEffectiveFrom('2026-09-01').toISOString().slice(0, 10)).toBe('2026-09-01')
        expect(() => ownersEffectiveFrom('2999-01-01')).toThrow('sau hôm nay')
        expect(() => ownersEffectiveFrom('abc')).toThrow('không hợp lệ')
    })
})
