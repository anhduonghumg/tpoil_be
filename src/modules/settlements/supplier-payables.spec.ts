import { BadRequestException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import * as ExcelJS from 'exceljs'
import { plainToInstance } from 'class-transformer'
import { validate } from 'class-validator'
import { payablesPeriod, summarizePayables, PayablesEvent } from './supplier-payables.logic'
import { SupplierPayablesService } from './supplier-payables.service'
import { SupplierPayablesQueryDto } from './supplier-payables.dto'
import { renderSupplierPayablesWorkbook } from './supplier-payables.workbook'
import { SupplierPayablesController } from './supplier-payables.controller'

const D = (value: string | number) => new Prisma.Decimal(value)
const supplier = { id: 's1', code: 'NCC01', name: 'Nhà cung cấp A' }
const entity = { id: 'e1', code: 'TP', party: { name: 'Thiên Phúc' } }
const query = { dateFrom: '2026-11-01', dateTo: '2026-11-30', currency: 'VND' }
const bank = { id: 'b1', amount: D(400), direction: 'OUT', externalRef: 'REF1', txnDate: new Date('2026-11-10T08:00:00Z'), description: 'Thanh toán NCC', counterpartyName: 'NCC A', bankAccount: { bankCode: 'BIDV', accountNo: '5010561429' } }
const order = { id: 'po1', orderNo: 'TM001', orderType: 'LOT', bizType: 'COMMERCIAL', currency: 'VND', supplier, legalEntity: entity }
function entry(id: string, type: string, amount: number, at: string, overrides: any = {}) {
    return { id, type, amountDelta: D(amount), effectiveAt: new Date(at), idempotencyKey: `invoice:${id}`, allocation: null, reversalOf: null,
        openItem: { supplier, legalEntity: entity, currency: 'VND', settlementType: 'PAYABLE', sourceType: 'DOCUMENT', invoice: { id: 'inv1', invoiceNo: 'HD01', purchaseOrder: order } }, ...overrides }
}
function setup(data: { entries?: any[]; payments?: any[]; terms?: any[]; pending?: any[] } = {}) {
    const db = {
        payableLedgerEntry: { findMany: jest.fn().mockResolvedValue(data.entries ?? []) },
        paymentRequestPayment: { findMany: jest.fn().mockResolvedValue(data.payments ?? []) },
        purchaseOrder: { findMany: jest.fn(async (args: any) => args.where.bizType === 'TERM' ? data.terms ?? [] : data.pending ?? []) },
        legalEntity: { findMany: jest.fn().mockResolvedValue([entity]) },
    }
    const prisma = { $transaction: jest.fn(async (callback: any) => callback(db)) }
    return { service: new SupplierPayablesService(prisma as any), db, prisma }
}
function event(id: string, date: string, amount: string, kind: PayablesEvent['kind'] = 'PURCHASE', extra: Partial<PayablesEvent> = {}): PayablesEvent {
    return { id, date, amount, kind, supplier, legalEntity: { id: entity.id, code: entity.code, name: entity.party.name }, currency: 'VND', documentNo: id, description: id, banks: [], ...extra }
}

describe('supplier payables period and arithmetic', () => {
    it('uses Vietnam day boundaries including the entire end date', () => {
        const period = payablesPeriod(query)
        expect(period.fromAt.toISOString()).toBe('2026-10-31T17:00:00.000Z')
        expect(period.toExclusiveAt.toISOString()).toBe('2026-11-30T17:00:00.000Z')
    })
    it.each([{ dateFrom: '2026-02-30', dateTo: '2026-11-30' }, { dateFrom: '2026-12-01', dateTo: '2026-11-30' }])('rejects invalid period %p', (range) => {
        expect(() => payablesPeriod(range)).toThrow(BadRequestException)
    })
    it('calculates the agreed opening + purchases - payments + adjustments and running balance', () => {
        const report = summarizePayables([
            event('opening', '2026-10-31', '100'), event('buy', '2026-11-05', '500'),
            event('paid', '2026-11-10', '-400', 'PAYMENT'), event('credit', '2026-11-15', '-20', 'ADJUSTMENT'),
            event('future', '2026-12-01', '999999'),
        ], [], query)
        expect(report.rows[0]).toMatchObject({ opening: '100', purchases: '500', payments: '400', adjustments: '-20', closing: '180' })
        expect(report.rows[0].movements.map((row) => row.balance)).toEqual(['600', '200', '180'])
    })
    it('treats balances imported at the start of the first reporting day as opening balances', () => {
        const report = summarizePayables([
            event('cutover', '2026-11-01', '100', 'OPENING'), event('buy', '2026-11-01', '500'),
            event('another-cutover', '2026-11-15', '20', 'OPENING'),
        ], [], query)
        expect(report.rows[0]).toMatchObject({ opening: '100', purchases: '500', adjustments: '20', closing: '620' })
        expect(report.rows[0].movements.map((movement) => movement.balance)).toEqual(['600', '620'])
    })
    it('keeps advances separate from payable totals, without netting different suppliers/entities', () => {
        const report = summarizePayables([
            event('payable', '2026-11-01', '100'), event('advance', '2026-11-02', '-40', 'PAYMENT', { supplier: { id: 's2', code: 'NCC02', name: 'B' } }),
            event('other-entity', '2026-11-02', '-30', 'PAYMENT', { legalEntity: { id: 'e2', code: 'KHAC', name: 'Pháp nhân khác' } }),
            event('usd', '2026-11-02', '999', 'PURCHASE', { currency: 'USD' }),
        ], [], query)
        expect(report.rows).toHaveLength(3)
        expect(report.totals).toMatchObject({ payable: '100', advance: '70', closing: '30' })
        expect(summarizePayables(report.rows.flatMap((row) => row.movements), [], { ...query, legalEntityId: 'e2' }).rows).toHaveLength(1)
    })
    it('retains exact decimal precision and opening balances without in-period movement', () => {
        const report = summarizePayables([event('a', '2026-10-20', '123456789012345678.1234'), event('b', '2026-11-03', '-0.0001', 'ADJUSTMENT')], [], query)
        expect(report.rows[0].closing).toBe('123456789012345678.1233')
        const next = summarizePayables([event('a', '2026-10-20', '250')], [], query)
        expect(next.rows[0]).toMatchObject({ opening: '250', purchases: '0', closing: '250', movements: [] })
    })
    it('whitelists date filters and requires both ends of the reporting period', async () => {
        const valid = plainToInstance(SupplierPayablesQueryDto, query)
        expect(await validate(valid, { whitelist: true })).toEqual([])
        expect(await validate(plainToInstance(SupplierPayablesQueryDto, { dateFrom: '2026-11-01' }))).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'dateTo' })]))
    })
})

describe('supplier payables source reconciliation', () => {
    it('does not count an advance again when allocated to an invoice or matched to a statement', async () => {
        const payment = { id: 'p1', paidAt: new Date('2026-11-10'), amountVnd: D(400), paymentRequest: { supplierInvoiceId: null, requestNo: 'DNTT01', purchaseOrder: order }, reconciliations: [{ bankTransaction: bank }] }
        const { service, db, prisma } = setup({ entries: [
            entry('old', 'OPEN', 100, '2026-10-01'), entry('buy', 'OPEN', 500, '2026-11-05'),
            entry('prepay', 'PAYMENT', -400, '2026-11-11', { idempotencyKey: 'commercial-prepay:p1:uuid' }), entry('credit', 'CREDIT_NOTE', -20, '2026-11-15'),
        ], payments: [payment] })
        const report = await service.build(query)
        expect(report.rows[0]).toMatchObject({ opening: '100', purchases: '500', payments: '400', adjustments: '-20', closing: '180' })
        const detail = await service.build({ ...query, supplierPartyId: supplier.id }, true)
        expect(detail.rows[0].movements).toHaveLength(3)
        expect(detail.rows[0].movements[1].banks[0]).toMatchObject({ reference: 'REF1', accountNo: '5010561429', amount: '400' })
        expect(db.payableLedgerEntry.findMany.mock.calls[0][0].where.effectiveAt.lt.toISOString()).toBe('2026-11-30T17:00:00.000Z')
        expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: 'RepeatableRead' }))
    })
    it('counts invoice-level payments and their reversal only once, including currently voided items', async () => {
        const { service } = setup({ entries: [entry('buy', 'OPEN', 500, '2026-11-01'), entry('paid', 'PAYMENT', -400, '2026-11-10', { idempotencyKey: 'commercial-payment:p1' }), entry('reverse', 'REVERSAL', 400, '2026-11-15', { idempotencyKey: 'commercial-payment:p1:reversal' })],
            payments: [{ id: 'p1', paidAt: new Date('2026-11-10'), amountVnd: D(400), paymentRequest: { supplierInvoiceId: 'inv1', purchaseOrder: order }, reconciliations: [{ bankTransaction: bank }] }] })
        expect((await service.build(query)).totals).toMatchObject({ purchases: '500', payments: '400', adjustments: '400', closing: '500' })
    })
    it('reconciles TERM provisional price, final adjustment, confirmed payment and supplier refund', async () => {
        const term = { ...order, id: 'term1', bizType: 'TERM', status: 'APPROVED', orderNo: 'TE001',
            termOrderDocuments: [{ id: 'doc', documentNo: 'DH01', totalAmountVnd: D(1000), documentDate: new Date('2026-11-01'), updatedAt: new Date('2026-11-01') }],
            pricingRuns: [{ id: 'run', version: 1, postedAt: new Date('2026-11-15'), stages: [{ totalAmountVnd: D(800) }] }],
            termBankInstructions: [{ id: 'unc', amountVnd: D(900), bankTransaction: { ...bank, amount: D(900) } }],
            termSettlementAdjustments: [{ id: 'refund', adjustmentType: 'REFUND', receivedAt: new Date('2026-11-16'), receivedAmountVnd: D(100), bankTransaction: { ...bank, id: 'in1', amount: D(100), direction: 'IN' } }],
        }
        const { service } = setup({ terms: [term] })
        const report = await service.build(query, true)
        expect(report.rows[0]).toMatchObject({ purchases: '1000', payments: '900', adjustments: '-100', closing: '0' })
        expect(report.rows[0].movements.map((row) => row.balance)).toEqual(['1000', '100', '-100', '0'])
    })
    it('does not duplicate TERM invoice liabilities, bank allocations, instructions or batch totals', async () => {
        const term = { ...order, id: 'term1', bizType: 'TERM', status: 'APPROVED', termOrderDocuments: [], pricingRuns: [{ id: 'run', postedAt: new Date('2026-11-02'), stages: [{ totalAmountVnd: D(500) }] }], termSettlementAdjustments: [], termBankInstructions: [{ id: 'unc', amountVnd: D(400), bankTransaction: bank }], termPaymentBatchItems: [{ paidAmountVnd: D(400) }] }
        const open = { supplier, legalEntity: entity, currency: 'VND', settlementType: 'PAYABLE', sourceType: 'DOCUMENT', invoice: { id: 'inv1', invoiceNo: 'HD01', purchaseOrder: term } }
        const { service } = setup({ terms: [term], entries: [entry('buy', 'OPEN', 500, '2026-11-01', { openItem: open }), entry('pay', 'PAYMENT', -400, '2026-11-10', { openItem: open, allocation: { bankTransaction: bank } })] })
        expect((await service.build(query)).totals).toMatchObject({ purchases: '500', payments: '400', closing: '100' })
    })
    it('never applies current overwritten provisional price to a past period', async () => {
        const { service } = setup({ terms: [{ ...order, bizType: 'TERM', status: 'APPROVED', pricingRuns: [], termBankInstructions: [], termSettlementAdjustments: [], termOrderDocuments: [{ id: 'doc', updatedAt: new Date('2026-12-01'), documentDate: new Date('2026-10-01'), totalAmountVnd: D(9999) }] }] })
        const report = await service.build(query)
        expect(report.totals.closing).toBe('0')
        expect(report.issues[0].message).toContain('sau kỳ báo cáo')
    })
    it('imports advance balances with the correct negative sign and retains pending orders visibly', async () => {
        const item = { supplier, legalEntity: entity, currency: 'VND', settlementType: 'ADVANCE', sourceType: 'OPENING_BALANCE', invoice: null }
        const { service } = setup({ entries: [entry('opening', 'OPEN', 40, '2026-10-01', { openItem: item })], pending: [{ ...order, legalEntity: entity }] })
        const report = await service.build(query)
        expect(report.rows[0]).toMatchObject({ opening: '-40', closing: '-40', advance: '40', issueCount: 1 })
        expect(report.issues[0].message).toContain('Chưa có hóa đơn')
    })
    it('paginates after calculating complete filtered totals', async () => {
        const entries = Array.from({ length: 35 }, (_, index) => entry(`row-${index}`, 'OPEN', 100, '2026-11-01', { openItem: { supplier: { ...supplier, id: `s${index}`, code: `NCC${String(index).padStart(2, '0')}` }, legalEntity: entity, currency: 'VND', settlementType: 'PAYABLE', sourceType: 'DOCUMENT', invoice: null } }))
        const { service } = setup({ entries })
        const page = await service.build({ ...query, page: 2, pageSize: 30 })
        expect(page.rows).toHaveLength(5)
        expect(page.meta.total).toBe(35)
        expect(page.totals.closing).toBe('3500')
        const full = await service.build(query, true)
        expect(full.rows).toHaveLength(35)
        const workbook = new ExcelJS.Workbook()
        await workbook.xlsx.load((await renderSupplierPayablesWorkbook(full)) as any)
        expect(workbook.getWorksheet('TONG HOP')!.getCell('H41').value).toBe(3500)
    })
    it('guards both viewing and exporting with existing purchase/banking permissions', () => {
        expect(Reflect.getMetadata('requiredPermissions', SupplierPayablesController)).toEqual(['purchases.view', 'banking.view'])
        expect(Reflect.getMetadata('__guards__', SupplierPayablesController).map((guard: any) => guard.name)).toEqual(['LoggedInGuard', 'PermissionsGuard'])
    })
})

describe('supplier payables Excel export', () => {
    it('writes the same complete period, balances, detail and bank references as the report', async () => {
        const { service } = setup({ entries: [entry('opening', 'OPEN', 100, '2026-10-01'), entry('buy', 'OPEN', 500, '2026-11-01'), entry('paid', 'PAYMENT', -400, '2026-11-10', { allocation: { bankTransaction: bank } }), entry('credit', 'CREDIT_NOTE', -20, '2026-11-15')] })
        const report = await service.build(query, true)
        const workbook = new ExcelJS.Workbook()
        await workbook.xlsx.load((await renderSupplierPayablesWorkbook(report)) as any)
        const summary = workbook.getWorksheet('TONG HOP')!
        expect(summary.getCell('A2').value).toContain('01/11/2026 đến 30/11/2026')
        expect(summary.getRow(6).values).toEqual([undefined, 'NCC01', supplier.name, 'TP', 100, 500, 400, -20, 180, ''])
        expect(summary.getCell('H7').value).toBe(180)
        expect(summary.views[0]).toMatchObject({ state: 'frozen', ySplit: 5 })
        const detail = workbook.getWorksheet('CHI TIET')!
        expect(detail.getCell('I6').value).toBe(100)
        expect(detail.getCell('J8').value).toBe('REF1')
        expect(detail.getCell('K8').value).toBe('BIDV · 5010561429')
        expect(detail.getCell(`I${detail.rowCount}`).value).toBe(180)
    })
    it('rejects export of an incomplete page and arithmetic mismatches', async () => {
        const { service } = setup({ entries: [entry('buy', 'OPEN', 500, '2026-11-01')] })
        const report = await service.build(query, true)
        await expect(renderSupplierPayablesWorkbook({ ...report, meta: { ...report.meta, total: 2 } })).rejects.toThrow('EXPORT_INCOMPLETE')
        report.rows[0].closing = '999'
        await expect(renderSupplierPayablesWorkbook(report)).rejects.toThrow('TOTAL_MISMATCH')
    })
    it('preserves balances exceeding Excel numeric precision as exact text', async () => {
        const { service } = setup({ entries: [entry('large', 'OPEN', 0, '2026-11-01', { amountDelta: D('123456789012345678.1234') })] })
        const report = await service.build(query, true)
        const workbook = new ExcelJS.Workbook()
        await workbook.xlsx.load((await renderSupplierPayablesWorkbook(report)) as any)
        expect(workbook.getWorksheet('TONG HOP')!.getCell('H6').value).toBe('123456789012345678.1234')
    })
})
