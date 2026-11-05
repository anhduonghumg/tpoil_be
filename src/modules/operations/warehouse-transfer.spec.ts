import { ConflictException } from '@nestjs/common'
import { Prisma, ReservationStatus } from '@prisma/client'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { SalesWarehouseScopeService } from 'src/modules/sales/sales-warehouse-scope.service'
import { WarehouseOperationsService } from './warehouse-operations.service'

/**
 * Chuyển kho thường chỉ mang đi phần TỰ DO của từng lô, và phải lưu được khi phân bổ vừa đủ
 * (Decimal coi 0 là số dương nên phép so sánh cũ luôn báo thiếu).
 */

const D = (value: number) => new Prisma.Decimal(value)
const scope = new SalesWarehouseScopeService({} as any)

type Restriction = { inventoryLotId: string; warehouseId: string; ownerPartyId: string; qty: number }

function groupRows(rows: Restriction[]) {
    return rows.map((row) => ({
        productId: 'P',
        inventoryLotId: row.inventoryLotId,
        warehouseId: row.warehouseId,
        ownerPartyId: row.ownerPartyId,
        _sum: { activeActualQty: D(row.qty) },
    }))
}

function makeSaveTransfer(options: {
    sellable: { onHand: number; reserved: number; pending: number; blocked: number }
    stocks: Array<{ inventoryLotId: string; actualQty: number; receivedAt: string }>
    reserved?: Restriction[]
    pending?: Restriction[]
}) {
    const created: any[] = []
    const tx: any = {
        warehouse: {
            findUnique: jest.fn().mockResolvedValue({ legalEntityId: 'LE', legalEntity: { partyId: 'O' } }),
        },
        inventoryMovement: { create: jest.fn().mockResolvedValue({ id: 'movement' }) },
        inventoryAvailabilityBalance: {
            findUnique: jest.fn().mockResolvedValue({
                onHandActualQty: D(options.sellable.onHand),
                reservedActualQty: D(options.sellable.reserved),
                pendingActualQty: D(options.sellable.pending),
                blockedActualQty: D(options.sellable.blocked),
            }),
        },
        stockBalance: {
            findMany: jest.fn().mockResolvedValue(
                options.stocks.map((stock) => ({
                    inventoryLotId: stock.inventoryLotId,
                    warehouseId: 'A',
                    productId: 'P',
                    ownerPartyId: 'O',
                    actualQty: D(stock.actualQty),
                    lot: { receivedAt: new Date(stock.receivedAt) },
                })),
            ),
        },
        inventoryReservationLine: {
            // Hàng khách gửi (đơn lô) không có trong các ca này: truy vấn có lọc theo phiếu giữ trả rỗng.
            groupBy: jest.fn((args: any) =>
                Promise.resolve(args.where?.reservation ? [] : groupRows(options.reserved ?? [])),
            ),
            findMany: jest.fn().mockResolvedValue(
                (options.reserved ?? []).map((row) => ({
                    productId: 'P',
                    warehouseId: row.warehouseId,
                    ownerPartyId: row.ownerPartyId,
                    inventoryLotId: row.inventoryLotId,
                    activeActualQty: D(row.qty),
                    withdrawalRequestLineId: null,
                    reservation: { withdrawalRequestId: null, salesOrder: { kind: 'SINGLE' } },
                })),
            ),
        },
        inventoryPendingRelease: { groupBy: jest.fn().mockResolvedValue(groupRows(options.pending ?? [])) },
        inventoryBlock: { groupBy: jest.fn().mockResolvedValue([]) },
        inventoryMovementLine: {
            create: jest.fn().mockImplementation(({ data }) => {
                created.push(data)
                return Promise.resolve(data)
            }),
            findMany: jest.fn().mockImplementation(() =>
                Promise.resolve(created.map((row, index) => ({ ...row, id: String(index) }))),
            ),
        },
        expectedSupply: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
    }
    const prisma: any = { $transaction: (fn: any) => fn(tx) }
    const service: any = new WarehouseOperationsService(prisma, new InventoryCoreService(), {} as any, scope)
    service.transfer = jest.fn().mockResolvedValue({ id: 'movement' })
    const save = (qty: number) =>
        service.saveTransfer({
            transferNo: 'CK-TEST',
            fromSupplierLocationId: 'A',
            toSupplierLocationId: 'B',
            ownerType: 'INTERNAL',
            transportMode: 'ROAD',
            transferDate: '2026-10-13',
            lines: [{ productId: 'P', qty }],
        })
    return { save, created }
}

describe('WarehouseOperationsService.saveTransfer — chuyển kho thường', () => {
    it('lưu được khi phân bổ vừa đủ và không sinh dòng lượng 0', async () => {
        const { save, created } = makeSaveTransfer({
            sellable: { onHand: 200, reserved: 0, pending: 0, blocked: 0 },
            stocks: [
                { inventoryLotId: 'lot-1', actualQty: 100, receivedAt: '2026-09-01' },
                { inventoryLotId: 'lot-2', actualQty: 100, receivedAt: '2026-09-02' },
            ],
        })

        await expect(save(100)).resolves.toEqual({ id: 'movement' })
        expect(created.map((row) => [row.inventoryLotId, row.plannedActualQty.toNumber()])).toEqual([
            ['lot-1', 100],
        ])
    })

    it('bỏ qua lô đang chờ hóa đơn, lấy lô còn tự do', async () => {
        const { save, created } = makeSaveTransfer({
            sellable: { onHand: 200, reserved: 0, pending: 100, blocked: 0 },
            stocks: [
                { inventoryLotId: 'pending-lot', actualQty: 100, receivedAt: '2026-09-01' },
                { inventoryLotId: 'free-lot', actualQty: 100, receivedAt: '2026-09-02' },
            ],
            pending: [{ inventoryLotId: 'pending-lot', warehouseId: 'A', ownerPartyId: 'O', qty: 100 }],
        })

        await save(50)
        expect(created.map((row) => [row.inventoryLotId, row.plannedActualQty.toNumber()])).toEqual([
            ['free-lot', 50],
        ])
    })

    it('chỉ lấy phần chưa giữ cho đơn bán của một lô', async () => {
        const { save, created } = makeSaveTransfer({
            sellable: { onHand: 200, reserved: 70, pending: 0, blocked: 0 },
            stocks: [
                { inventoryLotId: 'lot-1', actualQty: 100, receivedAt: '2026-09-01' },
                { inventoryLotId: 'lot-2', actualQty: 100, receivedAt: '2026-09-02' },
            ],
            reserved: [{ inventoryLotId: 'lot-1', warehouseId: 'A', ownerPartyId: 'O', qty: 70 }],
        })

        await save(50)
        expect(created.map((row) => [row.inventoryLotId, row.plannedActualQty.toNumber()])).toEqual([
            ['lot-1', 30],
            ['lot-2', 20],
        ])
    })

    it('lượng giữ của cùng lô ở kho khác không làm giảm phần tự do tại kho đi', async () => {
        const { save, created } = makeSaveTransfer({
            sellable: { onHand: 100, reserved: 0, pending: 0, blocked: 0 },
            stocks: [{ inventoryLotId: 'lot-1', actualQty: 100, receivedAt: '2026-09-01' }],
            reserved: [{ inventoryLotId: 'lot-1', warehouseId: 'B', ownerPartyId: 'O', qty: 100 }],
        })

        await save(100)
        expect(created[0].plannedActualQty.toNumber()).toBe(100)
    })
})

describe('WarehouseOperationsService.dispatchMovement — kiểm tra lại lô lúc xuất chuyển', () => {
    it('từ chối khi lô trên phiếu đã bị đơn bán giữ sau lúc lập phiếu', async () => {
        const tx: any = {
            $queryRaw: jest.fn().mockResolvedValue([]),
            $executeRaw: jest.fn().mockResolvedValue(1),
            inventoryMovement: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'movement',
                    movementNo: 'CK-TEST',
                    status: 'READY',
                    fromWarehouseId: 'A',
                    toWarehouseId: 'B',
                    dispatches: [],
                    lines: [
                        {
                            id: 'ml1',
                            productId: 'P',
                            ownerPartyId: 'O',
                            inventoryLotId: 'lot-1',
                            salesReservationLineId: null,
                            plannedActualQty: D(50),
                            plannedV15Qty: null,
                        },
                    ],
                }),
            },
            stockBalance: {
                findMany: jest.fn().mockResolvedValue([
                    { warehouseId: 'A', productId: 'P', ownerPartyId: 'O', inventoryLotId: 'lot-1', actualQty: D(100) },
                ]),
            },
            // Sau khi lập phiếu, một đơn bán đã giữ 80/100 của lô này.
            inventoryReservationLine: {
                groupBy: jest.fn().mockResolvedValue(
                    groupRows([{ inventoryLotId: 'lot-1', warehouseId: 'A', ownerPartyId: 'O', qty: 80 }]),
                ),
            },
            inventoryPendingRelease: { groupBy: jest.fn().mockResolvedValue([]) },
            inventoryBlock: { groupBy: jest.fn().mockResolvedValue([]) },
            inventoryDispatch: { create: jest.fn() },
        }
        const prisma: any = { $transaction: (fn: any) => fn(tx) }
        const inventory = new InventoryCoreService()
        const post = jest.spyOn(inventory, 'post')
        const service: any = new WarehouseOperationsService(prisma, inventory, {} as any, scope)

        await expect(service.dispatchMovement('movement')).rejects.toBeInstanceOf(ConflictException)
        expect(tx.inventoryDispatch.create).not.toHaveBeenCalled()
        expect(post).not.toHaveBeenCalled()
    })
})

describe('WarehouseOperationsService.arriveMovement — chuyển kho gắn đơn bán', () => {
    function makeArrive(options: { reservationStatus: ReservationStatus; orderStatus: string }) {
        const reservation = { id: 'hold', status: options.reservationStatus }
        const tx: any = {
            $queryRaw: jest.fn().mockResolvedValue([]),
            inventoryMovement: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'movement',
                    movementNo: 'CK-TEST',
                    status: 'IN_TRANSIT',
                    fromWarehouseId: 'A',
                    toWarehouseId: 'B',
                    salesOrderId: 'so1',
                    transferReason: 'Khách đổi kho nhận',
                    arrivals: [],
                    dispatches: [{ id: 'dispatch', lines: [] }],
                    lines: [
                        {
                            id: 'ml1',
                            productId: 'P',
                            ownerPartyId: 'O',
                            inventoryLotId: 'lot-1',
                            plannedActualQty: D(100),
                            plannedV15Qty: null,
                            salesReservationLine: {
                                id: 'source',
                                reservationId: reservation.id,
                                salesOrderLineId: 'ol1',
                                withdrawalRequestLineId: null,
                                reservation,
                            },
                        },
                    ],
                }),
                update: jest.fn(),
            },
            inventoryArrival: {
                create: jest.fn().mockResolvedValue({ id: 'arrival', arrivalNo: 'ARV-CK-TEST-1', lines: [] }),
                update: jest.fn(),
            },
            salesOrder: {
                findUnique: jest.fn().mockResolvedValue({ status: options.orderStatus, approvedAt: new Date() }),
                update: jest.fn(),
            },
            inventoryReservation: {
                update: jest.fn().mockImplementation(({ data }) => Promise.resolve(Object.assign(reservation, data))),
            },
            inventoryReservationLine: {
                aggregate: jest.fn().mockResolvedValue({ _max: { lineNo: 1 } }),
                create: jest.fn().mockResolvedValue({ id: 'destination' }),
            },
            salesOrderLine: { updateMany: jest.fn() },
            salesLotWithdrawalRequestLine: { updateMany: jest.fn() },
            expectedSupply: { updateMany: jest.fn() },
        }
        const prisma: any = { $transaction: (fn: any) => fn(tx) }
        const inventory: any = {
            post: jest.fn().mockResolvedValue({ id: 'posting' }),
            activateReservationLine: jest.fn().mockResolvedValue({}),
        }
        const salesDeliveries = { moveOpenDeliveriesToWarehouse: jest.fn().mockResolvedValue({ moved: 1, split: 0 }) }
        const holdReallocations = { backfillOpen: jest.fn().mockResolvedValue([]) }
        const service: any = new WarehouseOperationsService(prisma, inventory, salesDeliveries as any, scope, holdReallocations as any)
        service.transfer = jest.fn().mockResolvedValue({ id: 'movement' })
        return { service, tx, inventory, salesDeliveries, holdReallocations, reservation }
    }

    it('giữ lại hàng tại kho đến và dời lệnh xuất đang chờ theo hàng', async () => {
        const { service, tx, inventory, salesDeliveries, holdReallocations } = makeArrive({
            reservationStatus: ReservationStatus.ACTIVE,
            orderStatus: 'WAREHOUSE_PROCESSING',
        })

        await service.arriveMovement('movement')

        expect(inventory.activateReservationLine).toHaveBeenCalledTimes(1)
        expect(tx.inventoryReservation.update).not.toHaveBeenCalled()
        expect(tx.salesOrderLine.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({ data: { issueWarehouseId: 'B', receivingWarehouseAreaId: null } }),
        )
        expect(salesDeliveries.moveOpenDeliveriesToWarehouse).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({
                salesOrderId: 'so1',
                fromWarehouseId: 'A',
                toWarehouseId: 'B',
                salesOrderLineIds: ['ol1'],
            }),
        )
        // Hàng chuyển tới thì bù ngay cho các phiếu bán vượt đang chờ bù của mặt hàng đó.
        expect(holdReallocations.backfillOpen).toHaveBeenCalledWith(tx, expect.objectContaining({ productIds: ['P'] }))
    })

    it('mở lại phiếu giữ đã bị đóng lúc xuất chuyển (phiếu chuyển đang kẹt) rồi giữ tiếp', async () => {
        const { service, inventory, reservation } = makeArrive({
            reservationStatus: ReservationStatus.CONSUMED,
            orderStatus: 'WAREHOUSE_PROCESSING',
        })

        await service.arriveMovement('movement')

        expect(reservation.status).toBe(ReservationStatus.ACTIVE)
        expect(inventory.activateReservationLine).toHaveBeenCalledTimes(1)
    })

    it('đơn đã hủy trong lúc hàng đi đường thì hàng về là tồn bán được, không giữ lại', async () => {
        const { service, tx, inventory, salesDeliveries } = makeArrive({
            reservationStatus: ReservationStatus.RELEASED,
            orderStatus: 'CANCELLED',
        })

        await service.arriveMovement('movement')

        expect(inventory.post).toHaveBeenCalledTimes(1)
        expect(inventory.activateReservationLine).not.toHaveBeenCalled()
        expect(tx.salesOrderLine.updateMany).not.toHaveBeenCalled()
        expect(salesDeliveries.moveOpenDeliveriesToWarehouse).not.toHaveBeenCalled()
    })
})

describe('WarehouseOperationsService — bảo vệ phiếu giữ và phạm vi kho', () => {
    const siteActor = (warehouseId: string) =>
        ({ userId: 'u1', permissions: [], scopes: [{ type: 'site', scopeId: warehouseId }] }) as any

    function makeChangeReservation(reservation: any) {
        const tx: any = {
            inventoryReservation: {
                findUnique: jest.fn().mockResolvedValue(reservation),
                update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...reservation, ...data })),
            },
        }
        const prisma: any = { $transaction: (fn: any) => fn(tx) }
        const inventory: any = {
            releaseReservationLine: jest.fn().mockResolvedValue({}),
            consumeReservationLine: jest.fn().mockResolvedValue({}),
        }
        const service = new WarehouseOperationsService(prisma, inventory, {} as any, scope)
        return { service, inventory }
    }
    const line = (overrides: Record<string, unknown> = {}) => ({
        id: 'rl1',
        lineNo: 1,
        warehouseId: 'A',
        salesOrderLineId: null,
        withdrawalRequestLineId: null,
        activeActualQty: D(100),
        activeV15Qty: null,
        ...overrides,
    })

    it('không cho nhả trực tiếp phiếu giữ của đơn bán', async () => {
        const { service, inventory } = makeChangeReservation({
            id: 'hold',
            status: ReservationStatus.ACTIVE,
            withdrawalRequestId: null,
            lines: [line({ salesOrderLineId: 'ol1' })],
        })

        await expect(service.changeReservation('hold', 'RELEASED' as any)).rejects.toMatchObject({
            response: { code: 'RESERVATION_MANAGED_BY_SALES_FLOW' },
        })
        await expect(service.changeReservation('hold', 'CONSUMED' as any)).rejects.toMatchObject({
            response: { code: 'RESERVATION_MANAGED_BY_SALES_FLOW' },
        })
        expect(inventory.releaseReservationLine).not.toHaveBeenCalled()
        expect(inventory.consumeReservationLine).not.toHaveBeenCalled()
    })

    it('phiếu giữ thủ công vẫn nhả được, bỏ qua dòng đã về 0', async () => {
        const { service, inventory } = makeChangeReservation({
            id: 'hold',
            status: ReservationStatus.ACTIVE,
            withdrawalRequestId: null,
            lines: [line(), line({ id: 'rl2', lineNo: 2, activeActualQty: D(0) })],
        })

        await service.changeReservation('hold', 'RELEASED' as any, siteActor('A'))
        expect(inventory.releaseReservationLine).toHaveBeenCalledTimes(1)
    })

    it('người phụ trách kho khác không nhả được phiếu giữ của kho này', async () => {
        const { service, inventory } = makeChangeReservation({
            id: 'hold',
            status: ReservationStatus.ACTIVE,
            withdrawalRequestId: null,
            lines: [line()],
        })

        await expect(service.changeReservation('hold', 'RELEASED' as any, siteActor('B'))).rejects.toMatchObject({
            response: { code: 'SALES_WAREHOUSE_OUT_OF_SCOPE' },
        })
        expect(inventory.releaseReservationLine).not.toHaveBeenCalled()
    })

    it('lập phiếu chuyển phải phụ trách kho đi; nhận hàng phải phụ trách kho đến', async () => {
        const prisma: any = {
            $transaction: jest.fn(),
            inventoryMovement: {
                findUnique: jest.fn().mockResolvedValue({ fromWarehouseId: 'A', toWarehouseId: 'B' }),
            },
        }
        const service: any = new WarehouseOperationsService(prisma, {} as any, {} as any, scope)
        const dto = { fromSupplierLocationId: 'A', toSupplierLocationId: 'B', lines: [] } as any

        await expect(service.saveTransfer(dto, undefined, siteActor('B'))).rejects.toMatchObject({
            response: { code: 'SALES_WAREHOUSE_OUT_OF_SCOPE' },
        })
        await expect(service.changeTransferStatus('m1', 'COMPLETED', undefined, siteActor('A'))).rejects.toMatchObject({
            response: { code: 'SALES_WAREHOUSE_OUT_OF_SCOPE' },
        })
        await expect(service.changeTransferStatus('m1', 'IN_TRANSIT', undefined, siteActor('B'))).rejects.toMatchObject({
            response: { code: 'SALES_WAREHOUSE_OUT_OF_SCOPE' },
        })
        expect(prisma.$transaction).not.toHaveBeenCalled()
    })
})
