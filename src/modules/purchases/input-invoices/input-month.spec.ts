import { Prisma, type InputInvoice } from '@prisma/client'
import { period, gaps, reviewHash, monthly } from './input-month'

const D = Prisma.Decimal
test('calendar dates and Vietnam receipt timestamps have separate year boundaries', () => {
    const { date, time } = period('2026-12')
    expect(date.lt.toISOString()).toBe('2027-01-01T00:00:00.000Z')
    expect(time.gte.toISOString()).toBe('2026-11-30T17:00:00.000Z')
    expect(time.lt.toISOString()).toBe('2026-12-31T17:00:00.000Z')
    expect(() => period('2026-13')).toThrow()
})
test('direct invoices cover their own receipt, remaining PO volume is used once oldest first', () => {
    const receipt = (day: number, direct: number) => ({
        actualQty: new D(100),
        goodsReceipt: { receiptDate: new Date(day) },
        supplierInvoiceLines: [{ actualQty: new D(direct) }],
    })
    const result = gaps([receipt(3, 0), receipt(1, 125), receipt(2, 40)], new D('80.5'))
    expect(result.map((x) => x.missing.toString())).toEqual(['0', '0', '79.5'])
})
const inv = {
    id: 'a',
    status: 'CHANGE',
    series: 'C26',
    invoiceNo: '00001',
    sellerTax: '1234567890',
    currency: 'VND',
    total: new D(110),
    vat: new D(10),
    payload: { InvoiceRelateds: [{ InvoiceId: 'other' }] },
} as unknown as InputInvoice
test('a new related invoice reopens review while resync timestamps do not', () => {
    expect(reviewHash({ ...inv, updatedAt: new Date() })).toEqual(reviewHash(inv))
    expect(reviewHash({ ...inv, payload: { InvoiceRelateds: [] } })).not.toEqual(reviewHash(inv))
})
test('a review cannot hide a difference from a manually entered invoice', async () => {
    const inputs = [{ ...inv, reviews: [{ reviewed: true, fingerprint: reviewHash(inv) }] }]
    const local = {
        id: 'b',
        supplier: { taxCode: inv.sellerTax },
        invoiceSymbol: 'c26',
        invoiceNo: '1',
        totalAmount: new D(100),
        currency: 'VND',
        status: 'POSTED',
    }
    const empty = { findMany: () => [] }
    const db = {
        inputInvoiceConnection: { findUniqueOrThrow: () => ({ legalEntityId: 'entity', environment: 'PRODUCTION', active: true }) },
        inputInvoice: { findMany: () => inputs },
        supplierInvoice: { findMany: () => [local] },
        purchaseTermSupplierInvoice: empty,
        goodsReceiptLine: empty,
        supplierInvoiceLine: empty,
    } as unknown as Prisma.TransactionClient
    const result = await monthly(db, 'id', '2026-12', 'check')
    expect(result.counts).toMatchObject({ check: 1, done: 0, local: 0 })
    expect(result.total).toBe('0')
    local.totalAmount = new D(110)
    expect((await monthly(db, 'id', '2026-12', 'done')).counts.done).toBe(1)
})

test('test connections cannot reconcile against real purchases', async () => {
    const db = {
        inputInvoiceConnection: { findUniqueOrThrow: () => ({ legalEntityId: 'entity', environment: 'TEST', active: true }) },
    } as unknown as Prisma.TransactionClient
    await expect(monthly(db, 'id', '2026-12')).rejects.toThrow('Thật')
})
