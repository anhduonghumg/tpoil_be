import { ConflictException } from '@nestjs/common'
import { InventoryPostingKind, Prisma, ReservationStatus } from '@prisma/client'
import { InventoryCoreService } from './inventory-core.service'

const decimal = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value)

describe('InventoryCoreService', () => {
    let service: InventoryCoreService

    beforeEach(() => {
        service = new InventoryCoreService()
    })

    it('returns the original posting for a repeated idempotency key', async () => {
        const original = { id: 'posting-1', entries: [] }
        const tx = {
            inventoryPosting: {
                findUnique: jest.fn().mockResolvedValue(original),
                create: jest.fn(),
            },
        } as unknown as Prisma.TransactionClient

        const result = await service.post(tx, {
            postingNo: 'POST-001',
            kind: InventoryPostingKind.RECEIPT,
            idempotencyKey: 'receipt:1',
            effectiveAt: new Date('2026-07-20T00:00:00Z'),
            source: { goodsReceiptId: 'receipt-1' },
            lines: [
                {
                    warehouseId: 'warehouse-1',
                    productId: 'product-1',
                    ownerPartyId: 'owner-1',
                    inventoryLotId: 'lot-1',
                    actualQtyDelta: 10,
                },
            ],
        })

        expect(result).toBe(original)
        expect(tx.inventoryPosting.create).not.toHaveBeenCalled()
    })

    it('rejects a posting that would make lot stock negative', async () => {
        const tx = {
            $executeRaw: jest.fn(),
            inventoryPosting: {
                findUnique: jest.fn().mockResolvedValue(null),
                create: jest.fn().mockResolvedValue({ id: 'posting-1', entries: [] }),
            },
            inventoryLot: {
                findMany: jest.fn().mockResolvedValue([{ id: 'lot-1', productId: 'product-1' }]),
            },
            stockBalance: {
                upsert: jest.fn().mockResolvedValue({
                    id: 'balance-1',
                    actualQty: decimal(2),
                    v15Qty: null,
                }),
                update: jest.fn(),
            },
            inventoryAvailabilityBalance: {
                upsert: jest.fn(),
                update: jest.fn(),
            },
        } as unknown as Prisma.TransactionClient

        await expect(
            service.post(tx, {
                postingNo: 'POST-002',
                kind: InventoryPostingKind.MOVEMENT_DISPATCH,
                idempotencyKey: 'dispatch:1',
                effectiveAt: new Date('2026-07-20T00:00:00Z'),
                source: { movementDispatchId: 'dispatch-1' },
                lines: [
                    {
                        warehouseId: 'warehouse-1',
                        productId: 'product-1',
                        ownerPartyId: 'owner-1',
                        inventoryLotId: 'lot-1',
                        actualQtyDelta: -3,
                    },
                ],
            }),
        ).rejects.toMatchObject({ response: { code: 'INSUFFICIENT_STOCK' } })
        expect(tx.stockBalance.update).not.toHaveBeenCalled()
    })

    it('updates stock and availability in the same posting transaction', async () => {
        const tx = {
            $executeRaw: jest.fn(),
            inventoryPosting: {
                findUnique: jest.fn().mockResolvedValue(null),
                create: jest.fn().mockResolvedValue({ id: 'posting-1', entries: [] }),
            },
            inventoryLot: {
                findMany: jest.fn().mockResolvedValue([{ id: 'lot-1', productId: 'product-1' }]),
            },
            stockBalance: {
                upsert: jest.fn().mockResolvedValue({
                    id: 'balance-1',
                    actualQty: decimal(5),
                    v15Qty: decimal(4),
                }),
                update: jest.fn(),
            },
            inventoryAvailabilityBalance: {
                upsert: jest.fn().mockResolvedValue({
                    id: 'availability-1',
                    onHandActualQty: decimal(5),
                    reservedActualQty: decimal(1),
                    pendingActualQty: decimal(1),
                    blockedActualQty: decimal(0),
                }),
                update: jest.fn(),
            },
        } as unknown as Prisma.TransactionClient

        await service.post(tx, {
            postingNo: 'POST-003',
            kind: InventoryPostingKind.RECEIPT,
            idempotencyKey: 'receipt:3',
            effectiveAt: new Date('2026-07-20T00:00:00Z'),
            source: { goodsReceiptId: 'receipt-3' },
            lines: [
                {
                    warehouseId: 'warehouse-1',
                    productId: 'product-1',
                    ownerPartyId: 'owner-1',
                    inventoryLotId: 'lot-1',
                    actualQtyDelta: 7,
                    v15QtyDelta: 6,
                },
            ],
        })

        expect(tx.stockBalance.update).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ actualQty: decimal(12), v15Qty: decimal(10) }),
            }),
        )
        expect(tx.inventoryAvailabilityBalance.update).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ onHandActualQty: decimal(12) }),
            }),
        )
    })

    it('rejects reservation when all on-hand stock is already restricted', async () => {
        const tx = {
            $executeRaw: jest.fn(),
            $queryRaw: jest.fn().mockResolvedValue([{ id: 'line-1' }]),
            inventoryReservationEvent: {
                findUnique: jest.fn().mockResolvedValue(null),
                create: jest.fn(),
            },
            inventoryReservationLine: {
                findUniqueOrThrow: jest.fn().mockResolvedValue({
                    id: 'line-1',
                    reservationId: 'reservation-1',
                    warehouseId: 'warehouse-1',
                    productId: 'product-1',
                    ownerPartyId: 'owner-1',
                    requestedActualQty: decimal(10),
                    activeActualQty: decimal(0),
                    reservation: { status: ReservationStatus.DRAFT },
                }),
            },
            inventoryAvailabilityBalance: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'availability-1',
                    onHandActualQty: decimal(10),
                    reservedActualQty: decimal(5),
                    pendingActualQty: decimal(3),
                    blockedActualQty: decimal(2),
                }),
                update: jest.fn(),
            },
        } as unknown as Prisma.TransactionClient

        await expect(
            service.activateReservationLine(tx, {
                reservationLineId: 'line-1',
                actualQty: 1,
                idempotencyKey: 'reserve:1',
                occurredAt: new Date('2026-07-20T00:00:00Z'),
            }),
        ).rejects.toBeInstanceOf(ConflictException)
        expect(tx.inventoryReservationEvent.create).not.toHaveBeenCalled()
    })

    it('tính lượng giữ/chờ/khóa của lô riêng theo từng kho và chủ hàng', async () => {
        // Cùng lô L nằm ở kho A và kho B (sau chuyển kho); chỉ kho B đang giữ 30 và chờ 10.
        const reservedGroupBy = jest.fn().mockResolvedValue([
            { inventoryLotId: 'L', warehouseId: 'B', ownerPartyId: 'O', _sum: { activeActualQty: decimal(30) } },
        ])
        const tx = {
            inventoryReservationLine: { groupBy: reservedGroupBy },
            inventoryPendingRelease: {
                groupBy: jest.fn().mockResolvedValue([
                    { inventoryLotId: 'L', warehouseId: 'B', ownerPartyId: 'O', _sum: { activeActualQty: decimal(10) } },
                ]),
            },
            inventoryBlock: { groupBy: jest.fn().mockResolvedValue([]) },
        } as unknown as Prisma.TransactionClient

        const restrictions = await service.lotRestrictions(tx, ['L', 'L'])

        expect(reservedGroupBy).toHaveBeenCalledWith(
            expect.objectContaining({ by: ['inventoryLotId', 'warehouseId', 'ownerPartyId'] }),
        )
        const atA = restrictions({ warehouseId: 'A', ownerPartyId: 'O', inventoryLotId: 'L' })
        const atB = restrictions({ warehouseId: 'B', ownerPartyId: 'O', inventoryLotId: 'L' })
        expect(atA.unavailable.toNumber()).toBe(0)
        expect(atB.reserved.toNumber()).toBe(30)
        expect(atB.pending.toNumber()).toBe(10)
        expect(atB.unavailable.toNumber()).toBe(40)
    })

    describe('nhả toàn bộ lượng giữ của một phiếu', () => {
        const makeTx = () => {
            const reservation = { id: 'hold', status: ReservationStatus.ACTIVE as ReservationStatus }
            const line = {
                id: 'source',
                reservationId: reservation.id,
                warehouseId: 'A',
                productId: 'P',
                ownerPartyId: 'O',
                activeActualQty: decimal(100),
                releasedActualQty: decimal(0),
                activeV15Qty: null,
                releasedV15Qty: null,
            }
            const closeReservation = jest
                .fn()
                .mockImplementation(({ data }) => Promise.resolve(Object.assign(reservation, data)))
            const tx = {
                $executeRaw: jest.fn(),
                $queryRaw: jest.fn().mockResolvedValue([{ id: line.id }]),
                inventoryReservationEvent: {
                    findUnique: jest.fn().mockResolvedValue(null),
                    create: jest.fn().mockImplementation(({ data }) => Promise.resolve(data)),
                },
                inventoryReservationLine: {
                    findUniqueOrThrow: jest.fn().mockResolvedValue(line),
                    update: jest.fn().mockImplementation(({ data }) => Promise.resolve(Object.assign(line, data))),
                    count: jest.fn().mockImplementation(() => Promise.resolve(line.activeActualQty.gt(0) ? 1 : 0)),
                },
                inventoryReservation: { updateMany: closeReservation },
                inventoryAvailabilityBalance: {
                    findUniqueOrThrow: jest.fn().mockResolvedValue({
                        id: 'balance',
                        onHandActualQty: decimal(100),
                        reservedActualQty: decimal(100),
                        pendingActualQty: decimal(0),
                        blockedActualQty: decimal(0),
                    }),
                    update: jest.fn(),
                },
            } as unknown as Prisma.TransactionClient
            return { tx, reservation, closeReservation }
        }
        const release = (tx: Prisma.TransactionClient, keepReservationOpen?: boolean) =>
            service.releaseReservationLine(tx, {
                reservationLineId: 'source',
                actualQty: 100,
                idempotencyKey: 'transfer-release',
                occurredAt: new Date('2026-10-13T00:00:00Z'),
                keepReservationOpen,
            })

        it('mặc định đóng phiếu giữ khi không còn dòng nào đang giữ', async () => {
            const { tx, reservation } = makeTx()
            await release(tx)
            expect(reservation.status).toBe(ReservationStatus.CONSUMED)
        })

        it('chuyển kho gắn đơn bán giữ phiếu còn hiệu lực để giữ lại ở kho đến', async () => {
            const { tx, reservation, closeReservation } = makeTx()
            await release(tx, true)
            expect(reservation.status).toBe(ReservationStatus.ACTIVE)
            expect(closeReservation).not.toHaveBeenCalled()
        })
    })
})
