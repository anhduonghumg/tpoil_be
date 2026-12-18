import { Prisma } from '@prisma/client'
import { compareOrder, suggestions, itemKey } from './input-matching'

const D = Prisma.Decimal
const item = {
    ItemName: 'Dầu DO 0,05S',
    UnitName: 'Lít',
    Quantity: 100,
    UnitPrice: 1000,
    DiscountAmount: 1000,
    VatRate: 10,
    AmountWithoutVat: 99000,
    VatAmount: 9900,
}
const invoice = { net: new D(99000), vat: new D(9900), total: new D(108900) }
const order: Parameters<typeof compareOrder>[0] = {
    id: 'po',
    orderNo: 'PO1',
    bizType: 'COMMERCIAL',
    orderDate: new Date(),
    orderType: 'LOT',
    termSupplierInvoices: [],
    lines: [
        {
            id: 'line',
            productId: 'product',
            receivingWarehouseId: null,
            product: { code: 'DO', name: 'Dầu', nameMisa: 'DAU DO 0.05S', uom: 'LITER' },
            unitPrice: new D(1000),
            discountAmount: new D(10),
            orderedQty: new D(150),
            taxRate: new D(10),
            supplierInvoiceLines: [{ actualQty: new D(50) }],
            receiptLines: [{ actualQty: new D(150), goodsReceiptId: 'gr' }],
            receivingWarehouse: null,
            plannedReceivingArea: null,
        },
    ],
}
test('explicit supplier mappings override names but never convert units', () => {
    const alias = new Map([[itemKey('Nhiên liệu', 'L'), 'product']])
    const line = { ...item, ItemName: 'NHIÊN LIỆU' }
    expect(compareOrder(order, [line], invoice, alias)?.exact).toBe(true)
    expect(compareOrder(order, [{ ...line, UnitName: 'L15' }], invoice, alias)).toBeNull()
    expect(compareOrder(order, [line], invoice)).toBeNull()
    expect(compareOrder(order, [item], invoice, new Map([[itemKey(item.ItemName, item.UnitName), 'different']]))).toBeNull()
})
test('matches MISA product name with unused quantity and per-unit discount', () => {
    const result = compareOrder(order, [item], invoice)
    expect(result?.exact).toBe(true)
    expect(result?.lines[0].remaining).toBe('100')
})
test.each([
    { Quantity: 101 },
    { UnitName: 'Lít 15' },
    { VatRate: 8 },
    { UnitPrice: 1005 },
    { DiscountAmount: 10 },
    { AmountWithoutVat: 99001 },
])('does not confirm discrepancies %p', (change) => {
    expect(compareOrder(order, [{ ...item, ...change }], invoice)?.exact).toBe(false)
})
test('flags ambiguous depots, repeated products, missing products and TERM pricing', () => {
    expect(compareOrder({ ...order, lines: [...order.lines, ...order.lines] }, [item], invoice)?.exact).toBe(false)
    expect(compareOrder(order, [item, item], invoice)?.exact).toBe(false)
    expect(compareOrder(order, [{ ...item, ItemName: 'Khác' }], invoice)).toBeNull()
    expect(compareOrder({ ...order, bizType: 'TERM' }, [item], invoice)?.exact).toBe(false)
})
test('wrong buyer never queries other purchase data', async () => {
    const findMany = jest.fn()
    const db = {
        inputInvoice: {
            findUniqueOrThrow: () => ({
                connection: { environment: 'PRODUCTION', active: true, taxCode: '1234567890' },
                buyerTax: 'wrong',
            }),
        },
        party: { findMany },
    }
    expect((await suggestions(db as unknown as Parameters<typeof suggestions>[0], 'inv')).candidates).toEqual([])
    expect(findMany).not.toHaveBeenCalled()
})
