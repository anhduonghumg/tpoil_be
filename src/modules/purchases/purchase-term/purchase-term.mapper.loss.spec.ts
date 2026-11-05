import { Prisma } from '@prisma/client'
import { PurchaseTermMapper } from './purchase-term.mapper'

describe('TERM receipt loss agreement metadata', () => {
    it('exposes the agreed voyage rate, its units and matching product/warehouse, including zero', () => {
        const result = PurchaseTermMapper.toOrderDetail({
            id: 'po', orderNo: 'PO1', lines: [], shipCharterOrders: [{
                id: 'charter', charterOrderNo: 'CT1', status: 'CONFIRMED',
                lossRatePercent: new Prisma.Decimal(0), qtyBasis: 'V15', productId: 'diesel', receivingWarehouseId: 'wh1',
            }],
        }, 'VIEW')
        expect(result.charter.voyages[0]).toEqual(expect.objectContaining({
            lossRatePercent: 0, qtyBasis: 'V15', productId: 'diesel', receivingWarehouseId: 'wh1',
        }))
    })
    it('preserves a missing agreement as null instead of zero', () => {
        const result = PurchaseTermMapper.toOrderDetail({ id: 'po', orderNo: 'PO1', lines: [],
            shipCharterOrders: [{ id: 'charter', charterOrderNo: 'CT1', status: 'DRAFT' }],
        }, 'VIEW')
        expect(result.charter.voyages[0].lossRatePercent).toBeNull()
        expect(result.charter.voyages[0].qtyBasis).toBeNull()
    })
})
