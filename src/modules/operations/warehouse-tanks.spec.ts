import { Prisma } from '@prisma/client'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { splitReservations, WarehouseTanksService } from './warehouse-tanks.service'

/** Bồn kho: các phần không chồng nhau, và chi tiết bấm vào cộng đúng số trên bồn. */

const D = (value: number) => new Prisma.Decimal(value)
const OWN = 'own'
const at = (day: string) => new Date(`${day}T03:00:00Z`)
const base = { warehouseId: 'w1', productId: 'p1', ownerPartyId: OWN }

const order = (orderNo: string, kind = 'SINGLE') => ({ id: `id-${orderNo}`, orderNo, orderDate: new Date('2026-11-20T00:00:00Z'), kind, customer: { code: 'KH1', name: 'Khách 1' } })
const reservation = (id: string, qty: number, extra: any = {}) => ({
    id,
    ...base,
    inventoryLotId: 'l1',
    activeActualQty: D(qty),
    withdrawalRequestLineId: null,
    salesOrderLine: { vehiclePlate: '29H-1' },
    withdrawalRequestLine: null,
    ...extra,
    reservation: {
        reservationNo: `GH-${id}`, reservedAt: at('2026-11-20'), manualReference: null, note: null,
        withdrawalRequestId: null, customer: null, withdrawalRequest: null, salesOrder: order(`BH-${id}`),
        ...(extra.reservation ?? {}),
    },
})

/*
 * Lô l1: tồn 1.000, khóa 50, chờ mở xuất 300 → đã mở xuất 650.
 * Giữ cho đơn 700 (BH-a 400 trước, BH-b 300 sau) → 650 xuất được, 50 chờ mở xuất. Khách gửi 100 nằm trên hàng chờ.
 * Lô l2: tồn 500, không ràng buộc.
 */
function make(overrides: any = {}) {
    const reservations = overrides.reservations ?? [
        reservation('b', 300, { reservation: { reservedAt: at('2026-11-25'), salesOrder: order('BH-b') } }),
        reservation('a', 400),
        reservation('c', 100, { reservation: { salesOrder: order('BL-c', 'LOT') } }),
    ]
    const prisma: any = {
        legalEntity: { findMany: jest.fn().mockResolvedValue([{ partyId: OWN }]) },
        stockBalance: {
            findMany: jest.fn(({ where }: any) =>
                Promise.resolve(
                    where.actualQty.lt === 0
                        ? (overrides.negatives ?? [])
                        : (overrides.stock ?? [
                              { ...base, inventoryLotId: 'l1', actualQty: D(1000) },
                              { ...base, inventoryLotId: 'l2', actualQty: D(500) },
                          ]),
                ),
            ),
        },
        inventoryReservationLine: { findMany: jest.fn().mockResolvedValue(reservations) },
        inventoryPendingRelease: { groupBy: jest.fn().mockResolvedValue([{ ...base, inventoryLotId: 'l1', _sum: { activeActualQty: D(300) } }]) },
        inventoryBlock: {
            groupBy: jest.fn().mockResolvedValue([{ ...base, inventoryLotId: 'l1', _sum: { activeActualQty: D(50) } }]),
            findMany: jest.fn().mockResolvedValue([{ id: 'k1', blockNo: 'KH1', productId: 'p1', activeActualQty: D(50), reasonCode: 'VARIANCE', createdAt: at('2026-11-21'), variance: { explanation: 'Chênh kiểm kê' } }]),
        },
        inventoryLot: {
            findMany: jest.fn().mockResolvedValue([
                { id: 'l1', lotNo: 'L1', receivedAt: at('2026-11-01'), releaseCode: 'TP', supplier: { code: 'NCC1', name: 'N' } },
                { id: 'l2', lotNo: 'L2', receivedAt: at('2026-11-02'), releaseCode: null, supplier: null },
            ]),
        },
        warehouse: { findMany: jest.fn().mockResolvedValue([{ id: 'w1', code: 'TH', name: 'Thanh Hà', area: null }]) },
        product: { findMany: jest.fn().mockResolvedValue([{ id: 'p1', code: 'DO05', name: 'Dầu Điêzen 0.05S Mức 2', uom: 'LITER' }]) },
        $queryRaw: jest.fn().mockResolvedValue(overrides.issued ?? [{ warehouseId: 'w1', productId: 'p1', qty: D(3000) }]),
    }
    return new WarehouseTanksService(prisma, new InventoryCoreService())
}

describe('splitReservations', () => {
    it('đơn giữ trước được tính trên hàng đã mở xuất trước, tổng luôn khớp', () => {
        const rows = splitReservations([{ qty: 300, reservedAt: at('2026-11-25'), n: 'b' }, { qty: 400, reservedAt: at('2026-11-20'), n: 'a' }], 50)
        expect(rows.map((row) => [row.line.n, row.ready, row.awaiting])).toEqual([['a', 400, 0], ['b', 250, 50]])
    })
})

describe('WarehouseTanksService', () => {
    it('các phần không chồng nhau và cộng đúng tồn thực', async () => {
        const { tanks } = await make().overview()
        const [row] = tanks[0].rows
        expect(row.parts).toEqual({ onHand: 1500, available: 500, awaiting: 150, reservedReady: 650, reservedAwaiting: 50, consigned: 100, blocked: 50 })
        expect(row.sellable + row.held).toBe(row.parts.onHand)
        expect(row).toMatchObject({ sellable: 650, issuable: 1150, held: 850, overCommitted: 0, dailyIssue: 100, coverDays: 6.5 })
        expect(row.product.shortName).toBe('DO 0.05S')
    })

    it('30 ngày không xuất thì không nói đủ mấy ngày', async () => {
        const { tanks } = await make({ issued: [] }).overview()
        expect(tanks[0].rows[0].coverDays).toBeNull()
    })

    it('giữ nhiều hơn tồn thì báo hứa vượt; tồn âm báo riêng', async () => {
        const result = await make({
            stock: [{ ...base, inventoryLotId: 'l1', actualQty: D(700) }],
            negatives: [{ actualQty: D(-20), warehouse: { id: 'w1', name: 'Thanh Hà' }, product: { id: 'p1', code: 'DO05', name: 'Dầu Điêzen 0.05S Mức 2' } }],
        }).overview()
        expect(result.tanks[0].rows[0].overCommitted).toBeGreaterThan(0)
        expect(result.negatives[0]).toMatchObject({ qty: -20, product: { shortName: 'DO 0.05S' } })
    })

    it('chi tiết cộng đúng số trên bồn ở cả sáu nhóm', async () => {
        const service = make()
        const { parts } = (await service.overview()).tanks[0].rows[0]
        const { groups } = await service.details({ warehouseId: 'w1', productId: 'p1', permissions: ['sales.view'] })
        for (const [group, items] of Object.entries(groups)) expect(items.reduce((sum, item) => sum + item.qty, 0)).toBeCloseTo((parts as any)[group])
        expect(groups.reservedAwaiting).toMatchObject([{ title: 'BH-b', qty: 50, vehicle: '29H-1' }])
        expect(groups.consigned).toMatchObject([{ title: 'BL-c', salesOrderId: 'id-BL-c', customer: { code: 'KH1' } }])
        expect(groups.blocked).toMatchObject([{ title: 'KH1', note: 'Chênh kiểm kê' }])
        expect(groups.awaiting).toMatchObject([{ title: 'Lô L1', supplier: 'NCC1' }])
    })

    it('kho thấy tên khách nhưng không mở đơn; người chỉ xem vận hành thì ẩn cả hai', async () => {
        const item = async (permissions: string[]) => (await make().details({ warehouseId: 'w1', permissions })).groups.consigned[0]
        expect(await item(['sales.delivery.confirm'])).toMatchObject({ customer: { code: 'KH1' }, salesOrderId: null })
        expect(await item(['operations.view'])).toMatchObject({ customer: null, salesOrderId: null, title: 'BL-c' })
    })

    it('một đơn giữ trên nhiều lô gộp một dòng; phiếu rút không phải hàng khách gửi', async () => {
        const request = { requestNo: 'RL1', requestDate: new Date('2026-11-22T00:00:00Z'), vehiclePlate: '15C-2', customer: { code: 'KH2', name: 'K2' }, salesOrderId: 'so9' }
        const { groups } = await make({
            reservations: [
                reservation('a', 100),
                { ...reservation('a2', 60), inventoryLotId: 'l2', reservation: reservation('a', 1).reservation },
                reservation('r', 40, { withdrawalRequestLineId: 'wl', withdrawalRequestLine: { request }, reservation: { withdrawalRequestId: 'rq', salesOrder: order('BL-9', 'LOT') } }),
            ],
        }).details({ warehouseId: 'w1', permissions: ['sales.view'] })
        expect(groups.reservedReady.map((item) => [item.title, item.qty])).toEqual([['BH-a', 160], ['RL1', 40]])
        expect(groups.consigned).toEqual([])
    })
})
