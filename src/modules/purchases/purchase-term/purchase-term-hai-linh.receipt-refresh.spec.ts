import { Prisma } from '@prisma/client'
import { PurchaseTermHaiLinhService } from './purchase-term-hai-linh.service'

const D = (value: number) => new Prisma.Decimal(value)

function setup(options: { manualCargo?: boolean; manualInvoice?: boolean } = {}) {
    const inv = {
        id: 'invoice', goodsReceiptId: 'receipt', qtyActual: D(2_000_000), receivedV15: D(options.manualInvoice ? 1_800_000 : 1_973_405),
        bnQtyActual: D(options.manualInvoice ? 100_000 : 2_002_303), stabilizationVndPerLiter: D(0), ethanolVndPerV15: null,
        provisionalAmountBeforeVat: D(30_000_000_000),
    }
    const order = {
        id: 'order', lines: [{ product: { code: 'DO' } }],
        termProfile: {
            pricingMethod: 'HAI_LINH', pricingParams: { product: 'DO' }, premiumUsdPerBbl: D(2),
            cargoMopsUsdPerBbl: D(80), cargoFxRate: D(26_000), cargoBillBbl: D(12_455.995),
            cargoTankActualLiter: options.manualCargo ? D(6_000_000) : null, cargoTankV15Liter: null,
        },
        termSupplierInvoices: [inv],
    }
    const tx = {
        purchasePricingStage: { findFirst: jest.fn().mockResolvedValue(null) },
        goodsReceipt: { findFirst: jest.fn().mockResolvedValue({ warehouse: { name: 'Bắc Ninh' }, lines: [{ tankQty: D(2_001_000), actualQty: D(2_002_303), tankQtyV15: D(1_970_000), v15Qty: D(2_000_000) }] }) },
        purchaseTermSupplierInvoice: { update: jest.fn(async ({ data }: any) => {
            Object.assign(inv, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)))
            return inv
        }) },
    }
    const service = new PurchaseTermHaiLinhService({} as any, {} as any)
    jest.spyOn(service as any, 'loadOrder').mockResolvedValue(order)
    jest.spyOn(service as any, 'lotDefaults').mockResolvedValue({ receipt: { billBbl: 12_455.995, tankActualLiter: 2_001_000, tankV15Liter: 1_970_000 } })
    return { service, tx, inv }
}

describe('Hai Linh results after receipt edits', () => {
    it('refreshes linked measurements and stored price results with receipt-derived cargo', async () => {
        const { service, tx, inv } = setup()

        await service.refreshReceiptDependencies(tx as any, 'order', 'receipt', { tankQty: 2_002_303, receivedV15: 1_973_405 })

        expect(inv.qtyActual.toString()).toBe('2000000')
        expect(inv.receivedV15.toString()).toBe('1970000')
        expect(inv.bnQtyActual.toString()).toBe('2001000')
        const persisted = tx.purchaseTermSupplierInvoice.update.mock.calls[1][0].data
        expect(persisted.officialRows.find((row: any) => row.code === 'tankActual').value).toBe(2_001_000)
        expect(persisted.officialAmountBeforeVat.greaterThan(0)).toBe(true)
        expect(persisted.calculatedAt).toBeInstanceOf(Date)
    })

    it('preserves independently entered whole-ship quantities and invoice measurements', async () => {
        const { service, tx, inv } = setup({ manualCargo: true, manualInvoice: true })

        await service.refreshReceiptDependencies(tx as any, 'order', 'receipt', { tankQty: 2_002_303, receivedV15: 1_973_405 })

        expect(inv.qtyActual.toString()).toBe('2000000')
        expect(inv.receivedV15.toString()).toBe('1800000')
        expect(inv.bnQtyActual.toString()).toBe('100000')
        const persisted = tx.purchaseTermSupplierInvoice.update.mock.calls[1][0].data
        expect(persisted.officialRows.find((row: any) => row.code === 'tankActual').value).toBe(6_000_000)
    })

    it.each([false, true])('reposts final pricing and cost only if dependent rows change: %s', async (changed) => {
        const { service, tx } = setup()
        jest.spyOn(service as any, 'haiLinhStage').mockResolvedValue({ id: 'final', inputSnapshot: { keepDiscount: false } })
        jest.spyOn(service as any, 'resolveFinal').mockResolvedValue({
            missing: [], draft: { amountBeforeVat: 100, rows: [{ code: 'tankActual', value: changed ? 2_001_000 : 2_002_303 }] },
        })
        const writeFinal = jest.spyOn(service as any, 'writeFinal').mockResolvedValue(undefined)
        const transaction = { ...tx, purchasePricingSheetRow: { findMany: jest.fn().mockResolvedValue([{ code: 'tankActual', calculatedValue: D(2_002_303) }]) } }

        await service.refreshReceiptDependencies(transaction as any, 'order', 'receipt', { tankQty: 2_002_303, receivedV15: 1_973_405 })

        expect(writeFinal).toHaveBeenCalledTimes(changed ? 1 : 0)
        if (changed) expect(writeFinal.mock.calls[0][0]).toBe(transaction)
    })
})
