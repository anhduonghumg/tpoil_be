import { PricingStageType, Prisma } from '@prisma/client'
import { PurchaseTermPricingService } from './purchase-term-pricing.service'

function setup() {
    const service = new PurchaseTermPricingService({} as any, {} as any)
    const snapshot = { billDate: '2026-10-09', fxRate: 26_000, premiumUsdPerBbl: 2, withdrawLossRatePercent: 0.1, priceDays: [{ quoteDate: '2026-10-08', priceUsdPerBbl: 80 }] }
    const order = {
        receipts: [{ lines: [{ billDate: new Date('2026-10-09') }] }],
        lines: [{ productId: 'product' }],
        pricingRuns: [{ id: 'run', createdAt: new Date(), stages: [{ stageType: PricingStageType.BOSS_SHEET, inputSnapshot: snapshot, note: 'Saved inputs' }] }],
    }
    jest.spyOn(service as any, 'getOrderForPricing').mockResolvedValue(order)
    const save = jest.spyOn(service, 'createBossSheet').mockResolvedValue({} as any)
    return { service, save, order, snapshot }
}

describe('boss sheet refresh after receipt measurement changes', () => {
    it('recalculates with the same bill date and keeps manual price inputs in the receipt transaction', async () => {
        const { service, save, snapshot } = setup()
        const tx = {} as any

        await service.refreshBossSheetPlatts('order', { tx, refreshQuantities: true })

        expect(save).toHaveBeenCalledWith('order', expect.objectContaining({
            billDate: '2026-10-09', priceDays: snapshot.priceDays, fxRate: 26_000, premiumUsdPerBbl: 2, withdrawLossRatePercent: 0.1, note: 'Saved inputs',
        }), 'run', tx)
    })

    it('keeps the original date-only behavior for callers that do not request quantity refresh', async () => {
        const { service, save } = setup()
        await service.refreshBossSheetPlatts('order')
        expect(save).not.toHaveBeenCalled()
    })

    it('does not create a boss sheet when none was saved', async () => {
        const { service, save, order } = setup()
        order.pricingRuns = []
        await service.refreshBossSheetPlatts('order', { refreshQuantities: true })
        expect(save).not.toHaveBeenCalled()
    })
})

describe('receipt price refresh at stored monetary precision', () => {
    it('does not post a revaluation that rounds to zero in the database', async () => {
        const D = (value: number | string) => new Prisma.Decimal(value)
        const service = new PurchaseTermPricingService({} as any, {} as any)
        jest.spyOn(service as any, 'revalueIssuedPortion').mockResolvedValue(0)
        const tx = {
            purchasePricingStage: { findUnique: jest.fn().mockResolvedValue({ lines: [{ productId: 'product', purchaseOrderLineId: 'line', unitVndPerLiter: D('0.33333333333') }] }) },
            inventoryCostLayer: { findUnique: jest.fn().mockResolvedValue({ id: 'cost', remainingActualQty: D(3), remainingValue: D(1) }), update: jest.fn() },
            costLayerEntry: { create: jest.fn() },
        }
        await (service as any).createCostLayers(tx, { receipts: [{ lines: [{ lot: { id: 'lot' }, productId: 'product', purchaseOrderLineId: 'line', ownerPartyId: 'owner', actualQty: D(3) }] }] }, 'run', 'stage')
        expect(tx.costLayerEntry.create).not.toHaveBeenCalled()
        expect(tx.inventoryCostLayer.update.mock.calls[0][0].data.remainingValue.toString()).toBe('1')
    })
})
