import { ConflictException } from '@nestjs/common'
import { Prisma, type InputInvoice } from '@prisma/client'
import { InputDrafts } from './input-drafts'
import { fingerprint, identity } from './input-source'
import { compareOrder } from './input-matching'
const D = Prisma.Decimal
const date = new Date('2026-12-12T00:00:00Z')
const input = {
    id: 'input',
    updatedAt: date,
    buyerTax: '0123456789',
    sellerTax: '0223456789',
    invoiceNo: '00001',
    series: 'C26ABC',
    currency: 'VND',
    issued: date,
    net: new D(1000),
    vat: new D(100),
    total: new D(1100),
    status: 'OTHER',
    payload: {
        Items: [{ ItemName: 'DO', UnitName: 'Lít', Quantity: 10, UnitPrice: 100, VatRate: 10, AmountWithoutVat: 1000, VatAmount: 100 }],
    },
    connection: {
        environment: 'PRODUCTION',
        active: true,
        taxCode: '0123456789',
        legalEntityId: 'entity',
        entity: { party: { taxCode: null } },
    },
}
const po = {
    id: 'po',
    orderNo: 'PO',
    orderType: 'SINGLE',
    bizType: 'COMMERCIAL',
    supplierCustomerId: 'supplier',
    supplier: { taxCode: input.sellerTax },
    legalEntityId: 'entity',
    currency: 'VND',
    status: 'APPROVED',
    orderDate: date,
    termSupplierInvoices: [],
    lines: [
        {
            id: 'line',
            productId: 'sku',
            receivingWarehouseId: 'warehouse',
            orderedQty: new D(20),
            supplierInvoiceLines: [],
            receiptLines: [],
            product: { code: 'DO', uom: 'LITER' },
            unitPrice: new D(100),
            taxRate: new D(10),
            discountAmount: new D(0),
        },
    ],
}
const dto = { orderId: 'po', version: date.toISOString() }
function setup() {
    const createInTransaction = jest.fn().mockResolvedValue({ id: 'draft', totalAmount: input.total, legalEntityId: 'entity' })
    const findUniqueOrThrow = jest.fn().mockResolvedValue(input)
    const create = jest.fn()
    const tx = {
        inputProductAlias: { findMany: () => [] },
        $queryRaw: jest.fn(),
        inputInvoice: { findUniqueOrThrow },
        purchaseOrder: { findUniqueOrThrow: jest.fn().mockResolvedValue(po) },
        party: { findMany: () => [{ id: 'supplier' }] },
        supplierInvoice: { findFirst: () => null },
        purchaseTermSupplierInvoice: { findFirst: () => null },
        inputInvoiceDraft: { findFirst: () => null, create },
    }
    const db = { $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) }
    return {
        tx,
        createInTransaction,
        service: new InputDrafts(
            db as unknown as ConstructorParameters<typeof InputDrafts>[0],
            { createInTransaction } as unknown as ConstructorParameters<typeof InputDrafts>[1],
        ),
    }
}
test('source fingerprint ignores MISA payment updates but catches item changes', () => {
    const r = input as unknown as InputInvoice
    expect(fingerprint({ ...r, payload: { ...input.payload, AmountPayment: 2 } })).toEqual(fingerprint(r))
    expect(fingerprint({ ...r, payload: { Items: [] } })).not.toEqual(fingerprint(r))
    expect(identity({ ...r, invoiceNo: '1', series: 'c26abc' }, 'entity')).toEqual(identity(r, 'entity'))
})
test('creates a partial commercial draft without allocating inventory', async () => {
    const { service, createInTransaction, tx } = setup()
    await service.save('input', dto, 'user')
    expect(createInTransaction).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ invoiceNo: '00001', lines: [expect.objectContaining({ purchaseOrderLineId: 'line', qty: 10 })] }),
        true,
    )
    expect(tx.inputInvoiceDraft.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ supplierInvoiceId: 'draft', createdBy: 'user' }),
    })
})
test.each([
    { connection: { ...input.connection, environment: 'TEST' } },
    { connection: { ...input.connection, active: false } },
    { status: 'CHANGE' },
    { buyerTax: 'wrong' },
    { sellerTax: 'wrong' },
    { currency: 'USD' },
    { total: new D(1400) },
    { updatedAt: new Date(0) },
])('rejects unsafe source %p', async (change) => {
    const { service, tx, createInTransaction } = setup()
    tx.inputInvoice.findUniqueOrThrow.mockResolvedValueOnce({ ...input, ...change })
    await expect(service.save('input', dto, 'user')).rejects.toThrow()
    expect(createInTransaction).not.toHaveBeenCalled()
})
test('TERM never writes a commercial invoice or exceeds the remaining quantity', async () => {
    const { service, tx, createInTransaction } = setup()
    const term = { ...po, bizType: 'TERM' }
    tx.purchaseOrder.findUniqueOrThrow.mockResolvedValueOnce(term)
    await service.save('input', dto, 'user')
    expect(createInTransaction).not.toHaveBeenCalled()
    expect(tx.inputInvoiceDraft.create).toHaveBeenCalledWith({ data: expect.objectContaining({ supplierInvoiceId: null }) })
    const full = { ...term, termSupplierInvoices: [{ qtyActual: new D(18) }] } as unknown as Parameters<typeof compareOrder>[0]
    expect(compareOrder(full, input.payload.Items, input)?.canDraft).toBe(false)
})
test.each(['P2002', 'P2034'])('maps unique and serialization collisions to HTTP 409 (%s)', async (code) => {
    const { service, tx } = setup()
    tx.inputInvoiceDraft.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('collision', { code, clientVersion: '6' }))
    await expect(service.save('input', dto, 'user')).rejects.toBeInstanceOf(ConflictException)
})
