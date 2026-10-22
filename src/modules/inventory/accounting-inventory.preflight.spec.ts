import { Prisma } from '@prisma/client'
import { AccountingInventoryService } from './accounting-inventory.service'

describe('Invoice accounting stock preflight', () => {
    function setup(qty = '10') {
        const tx: any = {
            accountingInventoryPosting: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'posting' }) },
            salesInvoice: { findUnique: jest.fn().mockResolvedValue({ id: 'invoice', invoiceNoInternal: 'HD01', salesOrderId: 'order', legalEntityId: 'legal',
                lines: [{ id: 'line', salesOrderLineId: 'order-line', productId: 'product', qty: new Prisma.Decimal(qty), netAmount: new Prisma.Decimal(199000), deliveryLine: null }],
            }) },
            inventoryReservation: { findMany: jest.fn().mockResolvedValue([{ lines: [{ id: 'reservation-line', salesOrderLineId: 'order-line', warehouseId: 'warehouse', activeActualQty: new Prisma.Decimal(10), lot: { supplierPartyId: 'supplier', releaseCode: 'TP', receivedAt: new Date('2026-01-01') } }] }]) },
        }
        return { tx, service: new AccountingInventoryService() }
    }
    it('checks allocation without creating a posting or consuming the reservation', async () => {
        const { tx, service } = setup()
        await expect(service.postSalesInvoice(tx, { salesInvoiceId: 'invoice', validateOnly: true })).resolves.toBeNull()
        expect(tx.accountingInventoryPosting.create).not.toHaveBeenCalled()
        expect(tx.inventoryReservation.findMany).toHaveBeenCalledTimes(1)
    })
    it('rejects an edited quantity above the traceable source before publication', async () => {
        const { tx, service } = setup('11')
        await expect(service.postSalesInvoice(tx, { salesInvoiceId: 'invoice', validateOnly: true })).rejects.toThrow('Không xác định đủ lô')
        expect(tx.accountingInventoryPosting.create).not.toHaveBeenCalled()
    })
    it('keeps the regular post path writing the same ledger entries', async () => {
        const { tx, service } = setup()
        await service.postSalesInvoice(tx, { salesInvoiceId: 'invoice' })
        expect(tx.accountingInventoryPosting.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ entries: { create: [expect.objectContaining({ qtyDelta: new Prisma.Decimal(-10), valueDelta: new Prisma.Decimal(-199000) })] } }) }))
    })
})
