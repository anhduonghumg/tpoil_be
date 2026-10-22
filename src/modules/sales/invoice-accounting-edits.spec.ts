import { Prisma } from '@prisma/client'
import { accountingSnapshot, applyInvoiceAccountingEdits, invoiceSourceFingerprint } from './invoice-accounting-edits'
import { InvoiceSourceDto } from './dto/sales-invoice.dto'

const d = (value: string | number) => new Prisma.Decimal(value)
const line = (id: string, qty = '10', price = '20000', discount = '100') => ({ salesOrderLineId: id, salesDeliveryLineId: null, description: id,
    qty: d(qty), unitPrice: d(price), discountAmount: d(qty).mul(discount), taxRate: d('0.1'), netAmount: d(qty).mul(d(price).minus(discount)), taxAmount: d(qty).mul(d(price).minus(discount)).mul('0.1'), lineTotal: d(qty).mul(d(price).minus(discount)).mul('1.1') })
const original = () => ({ order: { customer: { name: 'KH' }, currency: 'VND' }, lines: [line('a'), line('b')], totals: { grandTotal: d('437800') } })
function input(patch: Partial<InvoiceSourceDto> = {}) { return { expectedFingerprint: invoiceSourceFingerprint(original()), changeReason: 'Khách xác nhận lại lượng', ...patch } }

describe('Accounting invoice edits', () => {
    it('recalculates qty/discount/VAT exactly without modifying source lines', () => {
        const source = original(), old = JSON.stringify(source)
        const result = applyInvoiceAccountingEdits(source, input({ lineEdits: [{ salesOrderLineId: 'a', qty: '9.123456', discountUnitPrice: '125.12345678' }] }), invoiceSourceFingerprint(source), true)
        expect(result.changed).toBe(true)
        expect(result.lines[0].discountAmount.toString()).toBe('1141.5584')
        expect(result.lines[0].netAmount.toString()).toBe('181327.5616')
        expect(result.lines[0].taxAmount.toString()).toBe('18132.7562')
        expect(result.totals.grandTotal.toString()).toBe('418360.3178')
        expect(JSON.stringify(source)).toBe(old)
    })
    it('omits only the chosen line and retains both sides of the audit snapshot', () => {
        const source = original()
        const result = applyInvoiceAccountingEdits(source, input({ lineEdits: [{ salesOrderLineId: 'b', qty: '10', discountUnitPrice: '100', omitted: true }] }), invoiceSourceFingerprint(source), true)
        expect(result.lines.map(row => row.salesOrderLineId)).toEqual(['a'])
        expect(result.totals.grandTotal.toString()).toBe('218900')
        expect(accountingSnapshot(source.lines)).toHaveLength(2)
        expect(accountingSnapshot(result.lines)).toHaveLength(1)
    })
    it('never silently issues a stale preview, including unchanged drafts', () => {
        const source = original()
        source.lines[0].qty = d(11)
        expect(() => applyInvoiceAccountingEdits(source, input(), invoiceSourceFingerprint(source))).toThrow('Dữ liệu nguồn đã thay đổi')
    })
    it('requires reason only when persisting actual changes and preserves an unchanged price', () => {
        const source = original(), fp = invoiceSourceFingerprint(source)
        expect(applyInvoiceAccountingEdits(source, {}, fp, true).changed).toBe(false)
        const edits = { lineEdits: [{ salesOrderLineId: 'a', qty: '11', discountUnitPrice: '100' }], expectedFingerprint: fp }
        expect(applyInvoiceAccountingEdits(source, edits, fp).changed).toBe(true)
        expect(() => applyInvoiceAccountingEdits(source, edits, fp, true)).toThrow('Nhập lý do')
    })
    it.each(['0', '-1', 'NaN', 'Infinity'])('rejects invalid quantity %s', qty => {
        const source = original()
        expect(() => applyInvoiceAccountingEdits(source, input({ lineEdits: [{ salesOrderLineId: 'a', qty, discountUnitPrice: '100' }] }), invoiceSourceFingerprint(source))).toThrow()
    })
    it('rejects foreign/duplicate lines, excessive discounts and removing every line', () => {
        const source = original(), fp = invoiceSourceFingerprint(source)
        for (const edits of [
            [{ salesOrderLineId: 'foreign', qty: '1', discountUnitPrice: '0' }],
            [1, 2].map(() => ({ salesOrderLineId: 'a', qty: '1', discountUnitPrice: '0' })),
            [{ salesOrderLineId: 'a', qty: '1', discountUnitPrice: '20001' }],
            ['a', 'b'].map(id => ({ salesOrderLineId: id, qty: '1', discountUnitPrice: '0', omitted: true })),
        ]) expect(() => applyInvoiceAccountingEdits(source, input({ lineEdits: edits }), fp, true)).toThrow()
    })
    it('rounds header totals to exactly match persisted line totals and leaves unedited source objects untouched', () => {
        const source = original()
        const untouched = source.lines[1], originalNet = untouched.netAmount
        source.lines[0].unitPrice = d('20000.12345678')
        const fp = invoiceSourceFingerprint(source)
        const result = applyInvoiceAccountingEdits(source, { expectedFingerprint: fp, changeReason: 'Lượng thực tế', lineEdits: [{ salesOrderLineId: 'a', qty: '1.123456', discountUnitPrice: '0.12345678' }] }, fp, true)
        expect(result.totals.grandTotal.eq(result.lines.reduce((sum, row) => sum.plus(row.lineTotal), d(0)))).toBe(true)
        expect(untouched.netAmount).toBe(originalNet)
        expect(result.lines[1]).not.toBe(untouched)
    })
    it('distinguishes repeated order lines by source line number and keeps snapshot keys stable after omission', () => {
        const source = original()
        source.lines[1] = line('a', '20', '21000', '200')
        const fp = invoiceSourceFingerprint(source)
        expect(() => applyInvoiceAccountingEdits(source, { expectedFingerprint: fp, lineEdits: [{ salesOrderLineId: 'a', qty: '9', discountUnitPrice: '100' }] }, fp)).toThrow('Dòng sửa')
        const result = applyInvoiceAccountingEdits(source, { expectedFingerprint: fp, changeReason: 'Chỉ bỏ dòng đầu', lineEdits: [{ sourceLineNo: 1, salesOrderLineId: 'a', qty: '10', discountUnitPrice: '100', omitted: true }] }, fp, true)
        expect(result.lines).toHaveLength(1)
        expect(result.lines[0].qty.toString()).toBe('20')
        expect(accountingSnapshot(result.lines)[0].key).toBe(accountingSnapshot(source.lines)[1].key)
    })
})
