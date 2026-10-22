import { Prisma, SalesInvoiceStatus, SalesOrderKind } from '@prisma/client'
import { plainToInstance } from 'class-transformer'
import { validate } from 'class-validator'
import { filterUnissuedInvoices, invoiceColumnWhere, invoiceDateRange } from './invoice-list-filters'
import { ListSalesInvoicesQueryDto, ListUnissuedSalesInvoicesQueryDto } from './dto/sales-invoice.dto'
import { SalesInvoicesService } from './sales-invoices.service'

describe('Invoice column filters', () => {
    it('combines different text columns with AND and supports both invoice number types', () => {
        const clauses = invoiceColumnWhere({ orderNo: '  DB01 ', invoiceNo: '000123', productKeyword: ' DO ' })
        expect(clauses).toHaveLength(3)
        expect(clauses[0]).toMatchObject({ OR: expect.arrayContaining([{ salesOrder: { orderNo: { contains: 'DB01', mode: 'insensitive' } } }]) })
        expect(clauses[1]).toEqual({ OR: [{ misaInvoiceNo: { contains: '000123', mode: 'insensitive' } }, { invoiceNoInternal: { contains: '000123', mode: 'insensitive' } }] })
        expect(clauses[2]).toHaveProperty('lines.some.OR')
    })
    it('includes the full final day and excludes the next day', () => {
        const rows = ['2026-10-21T23:59:59.999Z', '2026-10-22T00:00:00.000Z'].map((date) => ({ sourceNo: 'DB', sourceDate: new Date(date), itemCodes: ['DO'], estimatedGrandTotal: '100' }))
        expect(filterUnissuedInvoices(rows, { orderDateFrom: '2026-10-21', orderDateTo: '2026-10-21' })).toHaveLength(1)
    })
    it('uses decimal comparisons for estimated total boundaries', () => {
        const rows = ['100', '100.00000001', '99.99999999'].map((total) => ({ sourceNo: 'DB', sourceDate: new Date(), itemCodes: ['DO'], estimatedGrandTotal: total }))
        expect(filterUnissuedInvoices(rows, { minTotal: 100, maxTotal: 100 }).map((row) => row.estimatedGrandTotal)).toEqual(['100'])
    })
    it('does not add conditions for empty filters and retains all sources', () => {
        expect(invoiceColumnWhere({ orderNo: ' ', productKeyword: '' })).toEqual([])
        const rows = [{ sourceNo: 'DB01', sourceDate: new Date(), itemCodes: ['DO'], estimatedGrandTotal: '0' }]
        expect(filterUnissuedInvoices(rows, {})).toEqual(rows)
    })
    it.each([{ orderDateFrom: '2026-10-22', orderDateTo: '2026-10-21' }, { minTotal: 200, maxTotal: 100 }])('rejects inverted range %p', (query) => {
        expect(() => invoiceDateRange(query)).toThrow()
    })
    it('validates inherited filters and transforms numeric query strings', async () => {
        const query = plainToInstance(ListUnissuedSalesInvoicesQueryDto, { orderNo: 'DB', minTotal: '100', orderDateFrom: '2026-10-21' })
        expect(await validate(query, { whitelist: true })).toEqual([])
        expect(query.minTotal).toBe(100)
        expect(query.orderNo).toBe('DB')
        const invalid = plainToInstance(ListSalesInvoicesQueryDto, { minTotal: 'not-number', orderDateFrom: 'invalid' })
        expect((await validate(invalid)).map((error) => error.property)).toEqual(expect.arrayContaining(['minTotal', 'orderDateFrom']))
    })
})

describe('Invoice list service filtering', () => {
    function setup() {
        const prisma: any = {
            salesInvoice: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(4) },
            salesOrder: { findMany: jest.fn().mockResolvedValue([]) },
            salesLotWithdrawalRequest: { findMany: jest.fn().mockResolvedValue([]) },
            $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
        }
        const service = new SalesInvoicesService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any)
        return { service, prisma }
    }
    it('preserves cancelled-draft visibility and applies the same SQL filters to rows and count', async () => {
        const { service, prisma } = setup()
        const result = await service.list({ orderNo: 'DB99', minTotal: 100, page: 2, limit: 20 })
        const query = prisma.salesInvoice.findMany.mock.calls[0][0]
        expect(query).toMatchObject({ skip: 20, take: 20, where: { NOT: { status: SalesInvoiceStatus.CANCELLED, issuedAt: null }, AND: expect.any(Array) } })
        expect(prisma.salesInvoice.count).toHaveBeenCalledWith({ where: query.where })
        expect(result.total).toBe(4)
    })
    it('unissued sources are filtered before pagination and credit warnings run only for the matching page', async () => {
        const { service, prisma } = setup()
        jest.spyOn(service as any, 'defaultVat').mockResolvedValue(null)
        jest.spyOn(service as any, 'summarizeUnissuedLines').mockReturnValue({ itemCodes: ['DO'], estimatedGrandTotal: '100', estimatedQty: '10' })
        const credit = jest.spyOn(service as any, 'invoiceCreditAssessment').mockResolvedValue(null)
        prisma.salesOrder.findMany.mockResolvedValue(Array.from({ length: 45 }, (_, i) => ({ id: `s${i}`, orderNo: i < 20 ? `SKIP${i}` : `KEEP${i}`, orderDate: new Date('2026-10-21'), kind: SalesOrderKind.SINGLE, customer: { id: 'c1', code: 'KH', accountingOwnerEmp: null }, lines: [], purchaseOrders: [] })))
        const result = await service.listUnissued({ orderNo: 'keep', productKeyword: 'do', minTotal: 100, page: 2, limit: 20 })
        expect(result.total).toBe(25)
        expect(result.items).toHaveLength(5)
        expect(result.items.every((item) => item.sourceNo.startsWith('KEEP'))).toBe(true)
        expect(credit).toHaveBeenCalledTimes(5)
        expect(new Prisma.Decimal(result.items[0].estimatedGrandTotal).toString()).toBe('100')
    })
})
