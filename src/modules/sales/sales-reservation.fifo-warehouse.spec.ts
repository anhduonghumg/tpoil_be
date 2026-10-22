import { Prisma } from '@prisma/client'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { SalesReservationService } from './sales-reservation.service'

/**
 * Một lô có thể nằm ở nhiều kho sau khi chuyển kho. Lượng giữ ở kho B không được trừ vào
 * tồn khả dụng của cùng lô đó ở kho A — trước đây gom theo riêng mã lô nên cả hai kho cùng
 * bị trừ, sinh ra thiếu hàng giả.
 */

const D = (value: number) => new Prisma.Decimal(value)

describe('SalesReservationService.fifoLots — cùng lô ở nhiều kho', () => {
    it('chỉ trừ lượng giữ tại đúng kho đang giữ', async () => {
        const stock = ['A', 'B'].map((warehouseId) => ({
            warehouseId,
            productId: 'P',
            ownerPartyId: 'O',
            inventoryLotId: 'L',
            actualQty: D(100),
        }))
        const tx: any = {
            stockBalance: { findMany: jest.fn().mockResolvedValue(stock) },
            inventoryReservationLine: {
                // Toàn bộ 30 đang giữ ở kho B.
                groupBy: jest.fn().mockResolvedValue([
                    { inventoryLotId: 'L', warehouseId: 'B', ownerPartyId: 'O', _sum: { activeActualQty: D(30) } },
                ]),
            },
            inventoryPendingRelease: { groupBy: jest.fn().mockResolvedValue([]) },
            inventoryBlock: { groupBy: jest.fn().mockResolvedValue([]) },
        }
        const service: any = new SalesReservationService(new InventoryCoreService(), {} as any)

        const rows = await service.fifoLots(
            tx,
            { warehouseAreaId: 'area', productId: 'P', ownerPartyId: 'O', supplySource: 'TP' },
            false,
        )

        expect(rows.map((row: any) => [row.warehouseId, row.availableQty.toNumber()])).toEqual([
            ['A', 100],
            ['B', 70],
        ])
    })
})
