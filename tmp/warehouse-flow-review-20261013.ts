// Read-only reproductions against current services. Uses mocks; never connects to a database.
import 'reflect-metadata'
import assert from 'node:assert/strict'
import { Prisma, ReservationStatus } from '@prisma/client'
import { InventoryCoreService } from '../src/modules/inventory/inventory-core.service'
import { SalesReservationService } from '../src/modules/sales/sales-reservation.service'
import { WarehouseOperationsService } from '../src/modules/operations/warehouse-operations.service'

const D = (n: number) => new Prisma.Decimal(n)

async function transferHoldLifecycle() {
    const core = new InventoryCoreService()
    const parent: any = { id: 'hold', status: ReservationStatus.ACTIVE }
    const line: any = { id: 'source', reservationId: parent.id, warehouseId: 'A', productId: 'P', ownerPartyId: 'O',
        activeActualQty: D(100), releasedActualQty: D(0), activeV15Qty: null, releasedV15Qty: null }
    const balance: any = { id: 'balance', onHandActualQty: D(100), reservedActualQty: D(100), pendingActualQty: D(0), blockedActualQty: D(0) }
    const tx: any = {
        $queryRaw: async () => [{ id: line.id }], $executeRaw: async () => 1,
        inventoryReservationEvent: { findUnique: async () => null, create: async ({ data }: any) => data },
        inventoryReservationLine: {
            findUniqueOrThrow: async ({ where }: any) => where.id === 'source' ? line : { id: 'destination', reservation: parent },
            update: async ({ data }: any) => Object.assign(line, data), count: async () => line.activeActualQty.gt(0) ? 1 : 0,
        },
        inventoryReservation: { updateMany: async ({ data }: any) => Object.assign(parent, data) },
        inventoryAvailabilityBalance: { findUniqueOrThrow: async () => balance, update: async ({ data }: any) => Object.assign(balance, data) },
    }
    await core.releaseReservationLine(tx, { reservationLineId: 'source', actualQty: 100, idempotencyKey: 'transfer-release', occurredAt: new Date() })
    assert.equal(parent.status, 'CONSUMED')
    await assert.rejects(core.activateReservationLine(tx, { reservationLineId: 'destination', actualQty: 100, idempotencyKey: 'transfer-reserve', occurredAt: new Date() }),
        (e: any) => e.response.code === 'RESERVATION_NOT_ACTIVATABLE')
    console.log('REPRODUCED: releasing the complete transfer hold closes it as CONSUMED; destination activation fails.')
}

async function crossWarehouseFifo() {
    const stock = ['A', 'B'].map(warehouseId => ({ warehouseId, productId: 'P', ownerPartyId: 'O', inventoryLotId: 'L', actualQty: D(100) }))
    const tx: any = {
        stockBalance: { findMany: async () => stock },
        inventoryReservationLine: { groupBy: async ({ by }: any) => {
            assert.deepEqual(by, ['inventoryLotId'])
            return [{ inventoryLotId: 'L', _sum: { activeActualQty: D(30) } }] // All 30 are held at B.
        } },
        inventoryPendingRelease: { groupBy: async () => [] }, inventoryBlock: { groupBy: async () => [] },
    }
    const service: any = new SalesReservationService(new InventoryCoreService(), {} as any)
    const rows = await service.fifoLots(tx, { warehouseAreaId: 'area', productId: 'P', ownerPartyId: 'O', supplySource: 'TP' }, false)
    assert.deepEqual(rows.map((r: any) => r.availableQty.toNumber()), [70, 70])
    console.log('REPRODUCED: same lot at A=100/B=100 with only B holding 30 returns A=70/B=70; correct amounts are A=100/B=70.')
}

async function transferPicksPendingLot() {
    const created: any[] = []
    const tx: any = {
        warehouse: { findUnique: async () => ({ legalEntityId: 'LE', legalEntity: { partyId: 'O' } }) },
        inventoryMovement: { create: async () => ({ id: 'movement' }) },
        inventoryAvailabilityBalance: { findUnique: async () => ({ onHandActualQty: D(200), reservedActualQty: D(0), pendingActualQty: D(100), blockedActualQty: D(0) }) },
        stockBalance: { findMany: async () => [
            { inventoryLotId: 'pending-lot', actualQty: D(100), lot: { receivedAt: new Date('2026-09-01') } },
            { inventoryLotId: 'free-lot', actualQty: D(100), lot: { receivedAt: new Date('2026-09-02') } },
        ] },
        inventoryMovementLine: { create: async ({ data }: any) => { created.push(data); return data }, findMany: async () => created.map((r, i) => ({ ...r, id: String(i) })) },
        expectedSupply: { createMany: async () => ({ count: created.length }) },
    }
    const service: any = new WarehouseOperationsService({ $transaction: async (fn: any) => fn(tx) } as any, new InventoryCoreService())
    service.transfer = async () => ({ id: 'movement' })
    await assert.rejects(service.saveTransfer({ transferNo: 'TRANSFER-REPRO', fromSupplierLocationId: 'A', toSupplierLocationId: 'B', ownerType: 'INTERNAL', transportMode: 'ROAD', transferDate: '2026-10-13', lines: [{ productId: 'P', qty: 50 }] }),
        (e: any) => e.response.code === 'STOCK_LOT_ALLOCATION_FAILED')
    assert.equal(created[0].inventoryLotId, 'pending-lot')
    assert.equal(created[0].plannedActualQty.toNumber(), 50)
    // Core's aggregate invariant permits dispatch: 150 on hand - 100 pending = 50.
    service.inventory.assertAvailabilityInvariant({ onHandActualQty: D(150), reservedActualQty: D(0), pendingActualQty: D(100), blockedActualQty: D(0) })
    assert.equal(D(0).isPositive(), true)
    console.log('REPRODUCED: ordinary transfer fails even with enough stock because Decimal(0).isPositive() is true.')
    console.log('ALSO CONFIRMED: allocation selects the pending lot; after fixing the zero guard, aggregate invariant would allow this restricted lot to move.')
}

async function main() {
    await transferHoldLifecycle()
    await crossWarehouseFifo()
    await transferPicksPendingLot()
    console.log('3/3 read-only reproductions confirmed.')
}
main().catch(e => { console.error(e); process.exitCode = 1 })
