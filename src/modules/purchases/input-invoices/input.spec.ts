import { BadRequestException } from '@nestjs/common'
import type { InputInvoiceConnection } from '@prisma/client'
import axios from 'axios'
import { checkDates, isoDay, MisaInput, organizations } from './misa-input'
import { InputSync, normalize } from './input-sync'
import { decryptSecret } from 'src/common/crypto/secret-box'

const c = {
    environment: 'PRODUCTION',
    active: true,
    id: 'a',
    taxCode: '1234567890-001',
    subscriber: 'sub',
    org: 'branch',
    fromDate: '2025-01-01',
    entity: { party: { taxCode: '1234567890001' } },
} as unknown as InputInvoiceConnection
const row = {
    InvoiceId: 'x',
    InvoiceNo: '0001',
    InvoiceDate: '2025-01-01T00:00:00+07:00',
    BuyerTaxCode: '1234567890001',
    TotalAmountWithoutVat: '100.12',
    TotalVATAmount: 10,
    TotalAmount: '110.12',
    Items: [{ ItemName: 'DO' }],
}
const serial = { run: (_key: string, _ms: number, fn: () => Promise<unknown>) => fn() } as unknown as ConstructorParameters<
    typeof MisaInput
>[0]
const request = jest.spyOn(axios, 'request')
const old = process.env.SETTINGS_SECRET
beforeEach(() => {
    request.mockReset()
    process.env.SETTINGS_SECRET = 'fake-test-only'
})
afterAll(() => {
    request.mockRestore()
    if (old === undefined) delete process.env.SETTINGS_SECRET
    else process.env.SETTINGS_SECRET = old
})
function setup() {
    const cache = new Map<string, string>()
    const redis = { get: (k: string) => cache.get(k), set: (k: string, v: string) => cache.set(k, v), del: (k: string) => cache.delete(k) }
    return { cache, misa: new MisaInput(serial, redis as unknown as ConstructorParameters<typeof MisaInput>[1]) }
}
test('validates date windows and Vietnam midnight', () => {
    expect(isoDay(new Date('2025-11-01T17:00:00Z'))).toBe('2025-11-02')
    expect(() => checkDates('2025-02-29', '2025-03-01')).toThrow()
    expect(() => checkDates('2024-01-01', '2025-02-01')).toThrow()
})
test('organization tree preserves child IDs and rejects path traversal', () => {
    expect(organizations([{ Id: 'root', Children: [{ Id: 'org', Name: 'Chi nhánh' }] }])).toHaveLength(2)
    expect(() => organizations([{ Id: '../other' }])).toThrow()
})
test('auth material is sealed and JWT reused across pages and database reads', async () => {
    const { misa, cache } = setup()
    for (const Data of [
        'sub;secret-test-only',
        { AccessToken: 'jwt-test-only', ExpiredAt: new Date(Date.now() + 300000).toISOString() },
        { Id: 'sub' },
        [{ Id: 'branch' }],
        { Total: 1, Data: [row] },
    ])
        request.mockResolvedValueOnce({ status: 200, data: { Success: true, Data } })
    const info = await misa.discover('client', c.taxCode, 'user', 'dummy')
    expect(decryptSecret(info.secureToken)).toBe('secret-test-only')
    expect([...cache.values()].join(' ')).not.toContain('jwt-test-only')
    const page = await misa.page({ ...c, ...info, updatedAt: new Date() }, { Take: 100, Skip: 0 })
    expect(page.rows).toEqual([row])
    expect(request).toHaveBeenCalledTimes(5)
    expect(request.mock.calls[4][0]).toMatchObject({
        method: 'GET',
        url: 'sub/branch/invoices/v2/modified',
        headers: { Authorization: 'Bearer jwt-test-only' },
    })
})
test.each(['TooManyRequests', 'KeyBlocked', 'KeyPermanentlyBlocked'])('halts all requests for blocked ClientID %s', async (ErrorCode) => {
    const { misa } = setup()
    request.mockResolvedValueOnce({
        status: 429,
        data: { Success: false, ErrorCode, RetryAt: new Date(Date.now() + 300000).toISOString() },
    })
    for (let i = 0; i < 2; i++) await expect(misa.discover('client', c.taxCode, 'user', 'dummy')).rejects.toThrow(BadRequestException)
    expect(request).toHaveBeenCalledTimes(1)
})
test('normalizes dates, leading zeros, decimal amounts and buyer mismatch', () => {
    const inv = normalize(c, row)
    expect(inv.invoiceNo).toBe('0001')
    expect(inv.total.toString()).toBe('110.12')
    expect(inv.search).toContain('DO')
    expect(inv.status).toBe('OTHER')
    expect(normalize(c, { ...row, BuyerTaxCode: 'wrong' }).status).toBe('BUYER')
    expect(normalize(c, { ...row, StatusInvoice: 4 }).status).toBe('CHANGE')
    expect(() => normalize(c, { ...row, OrgId: 'other' })).toThrow()
    expect(() => normalize(c, { ...row, TotalAmount: null })).toThrow()
})
function job(historical = false) {
    const run = {
        id: 'run',
        connectionId: c.id,
        actor: 'user',
        createdAt: new Date(),
        fromDate: c.fromDate,
        toDate: historical ? '2025-02-01' : isoDay(),
        byDate: historical,
    }
    const db = {
        inputInvoiceRun: { findUniqueOrThrow: () => run, updateMany: () => ({ count: 1 }), update: jest.fn() },
        inputInvoiceConnection: { findUniqueOrThrow: () => c, update: jest.fn() },
        inputInvoice: { upsert: jest.fn() },
        $transaction: jest.fn(),
    }
    const page = jest.fn().mockResolvedValueOnce({ rows: [row], total: 2 })
    return {
        db,
        page,
        sync: new InputSync(
            db as unknown as ConstructorParameters<typeof InputSync>[0],
            {} as ConstructorParameters<typeof InputSync>[1],
            { page } as unknown as MisaInput,
            serial,
        ),
    }
}
test.each([true, false])('only advance the incremental checkpoint on completed non-backfill jobs, historical=%s', async (historical) => {
    const { db, page, sync } = job(historical)
    page.mockResolvedValueOnce({ rows: [{ ...row, InvoiceId: 'y' }], total: 2 })
    await sync.process('run')
    expect(page.mock.calls[1][1]).toMatchObject({ Skip: 1, IsFilterInvDate: historical })
    expect(db.inputInvoice.upsert.mock.calls[0][0].where).toEqual({ connectionId_externalId: { connectionId: 'a', externalId: 'x' } })
    expect(db.inputInvoiceConnection.update).toHaveBeenCalledTimes(historical ? 0 : 1)
})
test.each([[], [row]])('missing or repeated page stops schedule without checkpoint', async (...rows) => {
    const { db, page, sync } = job()
    page.mockResolvedValueOnce({ rows, total: 2 })
    await expect(sync.process('run')).rejects.toThrow()
    expect(db.inputInvoiceConnection.update.mock.calls).toEqual([[{ where: { id: 'a' }, data: { automatic: false } }]])
})

test('an inactive connection cannot run a previously queued job', async () => {
    const { db, page, sync } = job()
    db.inputInvoiceConnection.findUniqueOrThrow = () => ({ ...c, active: false })
    await expect(sync.process('run')).rejects.toThrow()
    expect(page).not.toHaveBeenCalled()
})
test('a test account can use a different tax code but cannot be scheduled', async () => {
    const { db, page, sync } = job()
    db.inputInvoiceConnection.findUniqueOrThrow = () => ({ ...c, environment: 'TEST', automatic: true, taxCode: '1111111111' })
    await sync.enqueue('a', null)
    page.mockResolvedValueOnce({ rows: [{ ...row, InvoiceId: 'y' }], total: 2 })
    await sync.process('run')
    expect(page).toHaveBeenCalledTimes(2)
})

test('an output run reads OutInvoices, stores OutputInvoice rows, rematches and moves only the output checkpoint', async () => {
    const { db, page, sync } = job()
    const run = { ...db.inputInvoiceRun.findUniqueOrThrow(), direction: 'OUT' }
    db.inputInvoiceRun.findUniqueOrThrow = () => run
    const outputRow = { ...row, InvoiceId: 'out-1', SellerTaxCode: c.taxCode }
    page.mockReset()
    page.mockResolvedValueOnce({ rows: [outputRow], total: 1 })
    const extra = db as unknown as Record<string, unknown>
    extra.outputInvoice = { upsert: jest.fn(), findMany: jest.fn().mockResolvedValue([]) }
    extra.$queryRaw = jest.fn().mockResolvedValue([])
    db.inputInvoiceConnection.findUniqueOrThrow = () => ({ ...c, legalEntityId: 'le' }) as never
    await sync.process('run')
    expect(page.mock.calls[0][2]).toBe('OUT')
    expect(db.inputInvoice.upsert).not.toHaveBeenCalled()
    expect((extra.outputInvoice as { upsert: jest.Mock }).upsert.mock.calls[0][0].create).toMatchObject({ externalId: 'out-1', status: 'OTHER' })
    expect((extra.outputInvoice as { findMany: jest.Mock }).findMany).toHaveBeenCalled()
    expect(db.inputInvoiceConnection.update.mock.calls[0][0].data).toHaveProperty('lastOutSync')
})
