import { Prisma } from '@prisma/client'
import {
    missingOnCqt,
    matchOne,
    compare,
    needsReview,
    normalizeOut,
    numberKey,
    rateCode,
    serialKey,
    stateHash,
    type SystemInvoice,
} from './output-match'

const D = Prisma.Decimal
const c = { id: 'conn', org: 'org', subscriber: 'sub', taxCode: '2802198911' }
const row = {
    InvoiceId: 'inv-1',
    TransId: 'TX1',
    InvoiceNo: '00000021',
    Series: 'C26TPL',
    TemplateNo: '1',
    InvoiceDate: '2026-12-10T00:00:00+07:00',
    SellerTaxCode: '2802198911',
    BuyerName: 'Công ty A',
    BuyerTaxCode: '0104065410',
    TotalAmountWithoutVat: 1000000,
    TotalVATAmount: 0,
    TotalAmount: 1000000,
    StatusInvoice: 1,
    MCCQT: 'M1',
    Items: [{ ItemName: 'Dầu DO', Quantity: 100, UnitPrice: 10000, VatRate: -1 }],
}
const si: SystemInvoice = {
    id: 'si',
    status: 'ISSUED',
    documentType: 'ORIGINAL',
    invoiceDate: new Date('2026-12-10'),
    buyerTaxCode: '0104065410',
    currency: 'VND',
    taxTotal: new D(0),
    grandTotal: new D(1000000),
    misaInvoiceNo: '00000021',
    misaSerial: '1C26TPL',
    misaTransactionId: 'TX1',
    lines: [{ qty: new D(100), unitPrice: new D(10000), taxRateName: 'KCT' }],
    corrections: [],
}
const out = (r: Record<string, unknown> = {}) => normalizeOut(c, { ...row, ...r })

test('keys ignore leading zeros and the template digit in the serial', () => {
    expect(serialKey('1C26TPL')).toBe(serialKey('C26TPL'))
    expect(numberKey('00000021')).toBe('21')
    expect(rateCode('10%')).toBe(10)
    expect(rateCode('KKKNT')).toBe(-2)
    expect(rateCode('KHAC:3%')).toBeNull()
})

test('normalizes an output invoice and classifies CQT-side status', () => {
    const o = out()
    expect(o).toMatchObject({ externalId: 'inv-1', transId: 'TX1', buyer: 'Công ty A', status: 'OTHER', sourceStatus: 1, cqtCode: 'M1' })
    expect(o.search).toContain('Dầu DO')
    expect(out({ SellerTaxCode: '0100000000' }).status).toBe('SELLER')
    expect(out({ InfoND123: { ProcessingStatus: 2 } }).status).toBe('REJECTED')
    expect(out({ StatusInvoice: 4 }).status).toBe('CHANGE')
    expect(out({ IsDeleted: true }).status).toBe('DELETED')
    expect(() => out({ OrgId: 'other' })).toThrow()
})

test('an identical invoice has no discrepancies', () => {
    expect(compare(out(), si)).toEqual([])
})

test('reports where amounts, buyer, date and lines differ', () => {
    const diffs = compare(
        out({
            TotalAmount: 1000500,
            BuyerTaxCode: '0100000000',
            InvoiceDate: '2026-12-11T00:00:00+07:00',
            Items: [{ ItemName: 'Dầu DO', Quantity: 101, UnitPrice: 10000, VatRate: 10 }],
        }),
        si,
    )
    expect(diffs.map((d) => d.kind)).toEqual(['DATE', 'BUYER_TAX', 'TOTAL', 'LINE_QTY', 'LINE_VAT'])
    expect(diffs.find((d) => d.kind === 'LINE_VAT')).toMatchObject({ system: 'KCT', cqt: '10%' })
})

test('rounding within 1 đồng and decrease adjustments written as negatives are not differences', () => {
    expect(compare(out({ TotalAmount: 1000000.6, TotalAmountWithoutVat: -1000000 }), si)).toEqual([])
})

test('status on CQT must agree with the system', () => {
    expect(compare(out({ StatusInvoice: 4 }), si).map((d) => d.kind)).toEqual(['STATUS'])
    expect(compare(out({ StatusInvoice: 4 }), { ...si, status: 'REPLACED' })).toEqual([])
    expect(compare(out({ StatusInvoice: 5 }), si).map((d) => d.kind)).toEqual(['STATUS'])
    expect(compare(out({ StatusInvoice: 5 }), { ...si, corrections: [{ documentType: 'ADJUSTMENT' }] })).toEqual([])
    expect(compare(out({ StatusInvoice: 6 }), si).map((d) => d.kind)).toEqual(['STATUS'])
    expect(compare(out({ StatusInvoice: 2 }), si).map((d) => d.kind)).toEqual(['TYPE'])
})

test('a system invoice stuck before issue is flagged when CQT already has it', () => {
    expect(compare(out(), { ...si, status: 'ISSUE_FAILED' }).map((d) => d.kind)).toEqual(['ISSUE'])
})

test('rejection by CQT is reported with its reason', () => {
    const diffs = compare(out({ InfoND123: { ProcessingStatus: 2, ResonRejectText: 'Sai MST' } }), si)
    expect(diffs).toContainEqual(expect.objectContaining({ kind: 'REJECTED', cqt: 'Sai MST' }))
})

test('review stays valid only while the state hash is unchanged', () => {
    const base = { match: 'MISMATCH', status: 'OTHER', sourceStatus: 1, processing: null }
    expect(stateHash(base, [])).toBe(stateHash(base, []))
    expect(stateHash(base, [])).not.toBe(stateHash({ ...base, sourceStatus: 4 }, []))
    expect(needsReview('MATCHED', 'OTHER')).toBe(false)
    expect(needsReview('MATCHED', 'REJECTED')).toBe(true)
    expect(needsReview('ONLY_CQT', 'OTHER')).toBe(true)
})

test('matching uses only the same non-mock environment and rejects ambiguous invoice numbers', async () => {
    const candidate = { ...si, misaInvoiceNo: '21', misaSerial: '1C26TPL' }
    const db = {
        salesInvoice: { findMany: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([candidate, candidate]) },
        outputInvoice: { update: jest.fn() },
    }
    await matchOne(
        db as unknown as Prisma.TransactionClient,
        { legalEntityId: 'entity', environment: 'PRODUCTION' },
        out() as Parameters<typeof matchOne>[2],
    )
    for (const [query] of db.salesInvoice.findMany.mock.calls) {
        expect(query.where).toMatchObject({ legalEntityId: 'entity', misaEnvironment: 'PRODUCTION', misaMock: false })
    }
    expect(db.outputInvoice.update.mock.calls[0][0].data).toMatchObject({ salesInvoiceId: null, match: 'ONLY_CQT' })
})

test('missing invoice count is not capped and excludes mock, legacy and test invoices', async () => {
    const db = { salesInvoice: { count: jest.fn().mockResolvedValue(602), findMany: jest.fn().mockResolvedValue([]) } }
    const client = db as unknown as Prisma.TransactionClient
    const source = {
        legalEntityId: 'entity',
        fromDate: '2026-12-01',
        lastOutSync: new Date('2026-12-18T06:00:00Z'),
        environment: 'PRODUCTION' as const,
    }
    expect((await missingOnCqt(client, { ...source, environment: 'TEST' })).total).toBe(0)
    expect(db.salesInvoice.count).not.toHaveBeenCalled()
    expect((await missingOnCqt(client, source, 1, 0)).total).toBe(602)
    expect(db.salesInvoice.findMany).not.toHaveBeenCalled()
    await missingOnCqt(client, source, 3, 25)
    expect(db.salesInvoice.findMany.mock.calls[0][0]).toMatchObject({
        skip: 50,
        take: 25,
        where: { misaEnvironment: 'PRODUCTION', misaMock: false },
    })
})
