import 'reflect-metadata'
import { Prisma } from '@prisma/client'
import { validateSync } from 'class-validator'
import { CreateSupplierInvoiceLineDto } from './dto/supplier-invoice.dto'
import { SupplierInvoicesService } from './supplier-invoices.service'

const D = (value: number) => new Prisma.Decimal(value)

function setup(options: { warehouseId?: string; areaId?: string; orderType?: string; invoicedQty?: number } = {}) {
    const order = {
        id: 'po', supplierCustomerId: 'supplier', legalEntityId: 'entity',
        orderType: options.orderType ?? 'LOT', status: 'APPROVED', releaseCode: 'SOURCE',
    }
    const sourceLine = {
        id: 'po-line', purchaseOrderId: 'po', productId: 'product',
        receivingWarehouseId: options.warehouseId ?? null,
        plannedReceivingAreaId: options.areaId ?? null, orderedQty: D(3_000_000),
    }
    const tx: any = {
        party: { findUnique: jest.fn().mockResolvedValue({ id: 'supplier', roles: [{ id: 'role' }] }) },
        purchaseOrder: { findUnique: jest.fn().mockResolvedValue(order), update: jest.fn() },
        purchaseOrderLine: { findUnique: jest.fn().mockResolvedValue(sourceLine) },
        warehouse: { findUnique: jest.fn().mockResolvedValue({ legalEntityId: 'entity', areaId: 'area', parties: [{ id: 'assignment' }] }) },
        supplierInvoice: {
            findFirst: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockImplementation(async ({ data }) => ({
                id: 'invoice', purchaseOrderId: data.purchaseOrderId,
                lines: data.lines.create.map((line: any, index: number) => ({
                    ...line, id: `invoice-line-${index}`, purchaseOrderLineId: line.purchaseOrderLine?.connect.id,
                })),
            })),
        },
        commercialLotPosition: {
            upsert: jest.fn().mockResolvedValue({ id: 'position', invoicedQty: D(options.invoicedQty ?? 0) }),
            update: jest.fn(),
        },
        commercialLotInvoiceAllocation: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
    }
    const prisma: any = { $transaction: (fn: any) => fn(tx) }
    const service = new SupplierInvoicesService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any)
    jest.spyOn(service, 'detail').mockResolvedValue({ id: 'invoice' } as any)
    const dto: any = {
        supplierCustomerId: 'supplier', purchaseOrderId: 'po', invoiceNo: '001', invoiceDate: '2026-11-12',
        lines: [{ productId: 'product', purchaseOrderLineId: 'po-line', qty: 3_000_000, unitPrice: 20_000 }],
    }
    return { tx, dto, service }
}

describe('Supplier invoices for area-based commercial lots', () => {
    it('creates the full remaining quantity without a specific warehouse and preserves the PO area', async () => {
        const { service, dto, tx } = setup({ areaId: 'area' })
        await expect(service.create(dto)).resolves.toEqual({ id: 'invoice' })
        expect(tx.warehouse.findUnique).not.toHaveBeenCalled()
        expect(tx.supplierInvoice.create.mock.calls[0][0].data.legalEntityId).toBe('entity')
        expect(tx.commercialLotPosition.upsert).toHaveBeenCalledWith(expect.objectContaining({
            create: expect.objectContaining({ plannedWarehouseId: null, plannedWarehouseAreaId: 'area' }),
        }))
        expect(tx.commercialLotInvoiceAllocation.create.mock.calls[0][0].data.qty.toString()).toBe('3000000')
    })

    it('still rejects an invoice that exceeds the lot quantity', async () => {
        const { service, dto } = setup({ areaId: 'area', invoicedQty: 1 })
        await expect(service.create(dto)).rejects.toMatchObject({
            response: { code: 'LOT_INVOICE_QTY_EXCEEDS_ORDERED_QTY' },
        })
    })

    it('preserves the warehouse-based flow', async () => {
        const { service, dto, tx } = setup({ warehouseId: 'warehouse' })
        dto.lines[0].supplierLocationId = 'warehouse'
        await service.create(dto)
        expect(tx.warehouse.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'warehouse' } }))
        expect(tx.commercialLotPosition.upsert.mock.calls[0][0].create.plannedWarehouseId).toBe('warehouse')
    })

    it.each([
        ['a lot without any receiving scope', {}],
        ['a single order with only an area', { areaId: 'area', orderType: 'SINGLE' }],
    ])('requires a warehouse for %s', async (_label, options) => {
        const { service, dto } = setup(options)
        await expect(service.create(dto)).rejects.toMatchObject({ response: { code: 'INVOICE_LINE_LOCATION_REQUIRED' } })
    })

    it('requires a warehouse for a receipt-linked line', async () => {
        const { service, dto } = setup({ areaId: 'area' })
        dto.lines[0].goodsReceiptId = 'receipt'
        await expect(service.create(dto)).rejects.toMatchObject({ response: { code: 'INVOICE_LINE_LOCATION_REQUIRED' } })
    })

    it('rejects a warehouse outside the PO area', async () => {
        const { service, dto } = setup({ areaId: 'other-area' })
        dto.lines[0].supplierLocationId = 'warehouse'
        await expect(service.create(dto)).rejects.toThrow('INVOICE_LINE_LOCATION_MISMATCH')
    })

    it('still requires the exact source PO line', async () => {
        const { service, dto } = setup({ areaId: 'area' })
        delete dto.lines[0].purchaseOrderLineId
        await expect(service.create(dto)).rejects.toMatchObject({ response: { code: 'INVOICE_LINE_PURCHASE_ORDER_LINE_REQUIRED' } })
    })

    it('allows an omitted warehouse in the DTO but validates any supplied warehouse UUID', () => {
        const line = Object.assign(new CreateSupplierInvoiceLineDto(), {
            productId: '00000000-0000-4000-8000-000000000001', qty: 3_000_000,
        })
        expect(validateSync(line)).toHaveLength(0)
        line.supplierLocationId = 'invalid'
        expect(validateSync(line).map((error) => error.property)).toContain('supplierLocationId')
    })
})
