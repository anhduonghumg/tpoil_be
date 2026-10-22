import { Prisma, ReservationStatus, SalesHoldReallocationStatus, SalesOrderKind } from '@prisma/client'
import { SalesReservationService } from './sales-reservation.service'

/**
 * Đơn bị lấy hàng (hàng giữ đã được phân bổ lại cho đơn khác) được bù mỗi khi hệ thống giữ
 * lại được hàng cho nó. Lô mới giữ là hàng bù, kèm giá vốn của lô bù; phần chờ bù vượt quá
 * lượng đơn còn thiếu thì không cần bù nữa.
 */

const D = (value: number) => new Prisma.Decimal(value)

function makeService(options: {
    /** Đơn lô 100.000, đã rút bao nhiêu. */
    issuedQty: number
    heldQty: number
    /** Tồn tự do của lô bù. */
    freeStock: number
    /** Các phiếu phân bổ lại đang mở của dòng đơn: lượng đã lấy / đã bù. */
    open: Array<{ id: string; takenQty: number; backfilledQty?: number }>
    backfillLotCost?: { remainingActualQty: number; remainingValue: number; isProvisional: boolean }
    /** Lô bù tới kho bằng phiếu chuyển: phí chuyển, tổng lượng của phiếu, tỷ lệ hao hụt kho đi (%). */
    transfer?: { fee: number; movedQty: number; lossRatePercent: number }
}) {
    const reallocations = options.open.map((row, index) => ({
        id: row.id,
        reallocationNo: `PB261000${index + 1}`,
        donorSalesOrderLineId: 'line1',
        takenQty: D(row.takenQty),
        backfilledQty: D(row.backfilledQty ?? 0),
        waivedQty: D(0),
        status: SalesHoldReallocationStatus.PENDING_BACKFILL as SalesHoldReallocationStatus,
    }))
    const backfills: any[] = []
    const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        salesOrder: {
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                id: 'soA',
                orderNo: 'DL-A',
                kind: SalesOrderKind.LOT,
                orderDate: new Date('2026-10-01'),
                legalEntityId: 'le',
                customerPartyId: 'custA',
                legalEntity: { partyId: 'O' },
                lines: [
                    {
                        id: 'line1',
                        lineNo: 1,
                        productId: 'P',
                        orderedActualQty: D(100000),
                        orderedV15Qty: null,
                        supplySource: 'TP',
                        preferredSupplierPartyId: null,
                        product: { name: 'Dầu DO' },
                        issueWarehouse: { id: 'K1', name: 'Kho K1', areaId: 'a1', legalEntity: { partyId: 'O' } },
                        receivingWarehouseArea: null,
                        purchaseAllocations: [],
                        effectiveDeliveryLineId: null,
                        lotPosition: { totalQty: D(100000), issuedQty: D(options.issuedQty), adjustedQty: D(0) },
                    },
                ],
            }),
        },
        inventoryReservation: {
            findMany: jest.fn().mockResolvedValue(
                options.heldQty
                    ? [
                          {
                              id: 'res-master',
                              status: ReservationStatus.ACTIVE,
                              lines: [
                                  {
                                      salesOrderLineId: 'line1',
                                      activeActualQty: D(options.heldQty),
                                      warehouse: { id: 'K1', name: 'Kho K1' },
                                      lot: null,
                                  },
                              ],
                          },
                      ]
                    : [],
            ),
            create: jest.fn().mockResolvedValue({ id: 'res-new' }),
        },
        inventoryReservationLine: { create: jest.fn().mockResolvedValue({ id: 'rl-new' }) },
        documentSequence: { upsert: jest.fn().mockResolvedValue({ currentNo: 1 }) },
        salesHoldReallocation: {
            findMany: jest.fn().mockResolvedValue(reallocations),
            update: jest.fn().mockImplementation(({ where, data }) => {
                Object.assign(reallocations.find((row) => row.id === where.id)!, data)
                return Promise.resolve({})
            }),
        },
        salesHoldReallocationBackfill: {
            create: jest.fn().mockImplementation(({ data }) => {
                backfills.push(data)
                return Promise.resolve(data)
            }),
        },
        inventoryMovementLine: {
            findFirst: jest.fn().mockResolvedValue(
                options.transfer
                    ? {
                          movement: {
                              id: 'mv1',
                              fromWarehouseId: 'K5',
                              transferFee: D(options.transfer.fee),
                              lines: [{ plannedActualQty: D(options.transfer.movedQty) }],
                          },
                          lot: { product: { name: 'Dầu DO 0,05S' } },
                      }
                    : null,
            ),
        },
        warehouseLossRate: {
            findUnique: jest.fn().mockResolvedValue(
                options.transfer ? { withdrawLossRatePercent: D(options.transfer.lossRatePercent) } : null,
            ),
        },
        inventoryCostLayer: {
            findUnique: jest.fn().mockResolvedValue(
                options.backfillLotCost
                    ? {
                          remainingActualQty: D(options.backfillLotCost.remainingActualQty),
                          remainingValue: D(options.backfillLotCost.remainingValue),
                          isProvisional: options.backfillLotCost.isProvisional,
                      }
                    : null,
            ),
        },
    }
    const inventory: any = { activateReservationLine: jest.fn().mockResolvedValue({}) }
    const events: any = { record: jest.fn().mockResolvedValue({}) }
    const service = new SalesReservationService(inventory, events)
    ;(service as any).fifoLots = jest.fn().mockResolvedValue([
        {
            availableQty: D(options.freeStock),
            warehouseId: 'K1',
            productId: 'P',
            ownerPartyId: 'O',
            inventoryLotId: 'L2',
            warehouse: { name: 'Kho K1' },
            lot: { lotNo: 'L2', releaseCode: 'TP', supplier: { id: 's1', code: 'S1', name: 'NCC 1' } },
        },
    ])
    return { service, tx, reallocations, backfills, events }
}

const actor = { userId: 'u1' } as any

describe('SalesReservationService.reserveOrder — bù hàng cho đơn bị lấy', () => {
    it('lô mới giữ được ghi là hàng bù kèm giá vốn lô bù, phiếu chuyển "đã bù đủ"', async () => {
        // Đơn lô 100.000: đã rút 70.000, đang giữ 0, chờ bù 30.000. Lô L2 về, giá vốn 18.400.
        const { service, tx, reallocations, backfills, events } = makeService({
            issuedQty: 70000,
            heldQty: 0,
            freeStock: 80000,
            open: [{ id: 'pb1', takenQty: 30000 }],
            backfillLotCost: { remainingActualQty: 80000, remainingValue: 80000 * 18400, isProvisional: false },
        })

        await service.reserveOrder(tx, 'soA', actor)

        expect(backfills).toHaveLength(1)
        expect(backfills[0]).toMatchObject({ reallocationId: 'pb1', inventoryLotId: 'L2', warehouseId: 'K1' })
        expect(backfills[0].actualQty.toNumber()).toBe(30000)
        expect(backfills[0].unitCost.toNumber()).toBe(18400)
        expect(backfills[0].costIsProvisional).toBe(false)
        expect(reallocations[0].status).toBe(SalesHoldReallocationStatus.BACKFILLED)
        expect(reallocations[0].backfilledQty.toNumber()).toBe(30000)
        expect(events.record).toHaveBeenCalledWith(tx, expect.objectContaining({ eventType: 'HOLD_BACKFILL' }))
    })

    it('hàng về không đủ: bù một phần, phiếu lấy trước được bù trước', async () => {
        const { service, tx, reallocations, backfills } = makeService({
            issuedQty: 50000,
            heldQty: 0,
            freeStock: 25000,
            open: [
                { id: 'pb1', takenQty: 20000 },
                { id: 'pb2', takenQty: 30000 },
            ],
            backfillLotCost: { remainingActualQty: 25000, remainingValue: 25000 * 18400, isProvisional: true },
        })

        await service.reserveOrder(tx, 'soA', actor)

        expect(backfills.map((row) => [row.reallocationId, row.actualQty.toNumber()])).toEqual([
            ['pb1', 20000],
            ['pb2', 5000],
        ])
        expect(backfills[0].costIsProvisional).toBe(true)
        expect(reallocations[0].status).toBe(SalesHoldReallocationStatus.BACKFILLED)
        expect(reallocations[1].status).toBe(SalesHoldReallocationStatus.PARTIALLY_BACKFILLED)
        expect(reallocations[1].backfilledQty.toNumber()).toBe(5000)
    })

    it('đơn không còn thiếu hàng (đã giảm lượng/đã rút hết) thì phần chờ bù không cần bù nữa', async () => {
        // Đơn lô đã rút đủ 100.000 → đích giữ bằng 0, vẫn còn phiếu chờ bù 30.000.
        const { service, tx, reallocations, backfills } = makeService({
            issuedQty: 100000,
            heldQty: 0,
            freeStock: 80000,
            open: [{ id: 'pb1', takenQty: 30000 }],
        })

        await service.reserveOrder(tx, 'soA', actor)

        expect(backfills).toHaveLength(0)
        expect(reallocations[0].status).toBe(SalesHoldReallocationStatus.BACKFILLED)
        expect(reallocations[0].waivedQty.toNumber()).toBe(30000)
        expect(reallocations[0].backfilledQty.toNumber()).toBe(0)
    })
})

describe('SalesReservationService.reserveOrder — bù bằng hàng chuyển từ kho khác', () => {
    it('giá vốn bù = giá lô + cước chia theo lít + hao hụt theo định mức kho đi', async () => {
        // Lô L2 chuyển từ K5 về K1: giá lô 17.600, phí chuyển 3.750.000 cho 25.000 lít, hao hụt 0,3%.
        const { service, tx, backfills } = makeService({
            issuedQty: 75000,
            heldQty: 0,
            freeStock: 25000,
            open: [{ id: 'pb1', takenQty: 25000 }],
            backfillLotCost: { remainingActualQty: 25000, remainingValue: 25000 * 17600, isProvisional: false },
            transfer: { fee: 3750000, movedQty: 25000, lossRatePercent: 0.3 },
        })

        await service.reserveOrder(tx, 'soA', actor)

        expect(backfills).toHaveLength(1)
        const row = backfills[0]
        expect(row.sourceMovementId).toBe('mv1')
        expect(row.freightUnitCost.toNumber()).toBe(150)
        // 17.600 / (1 − 0,003) − 17.600 ≈ 52,96
        expect(row.lossUnitCost.toNumber()).toBeCloseTo(52.959, 2)
        expect(row.unitCost.toNumber()).toBeCloseTo(17802.959, 2)
    })
})

describe('SalesReservationService.releaseOrder — đơn dính phân bổ lại nhả hết lượng giữ', () => {
    it('đơn bị lấy hủy: phần chờ bù được đóng, kế hoạch chưa thực hiện bị bỏ', async () => {
        const open = [
            {
                id: 'pb1',
                takenQty: D(30000),
                backfilledQty: D(10000),
                waivedQty: D(0),
            },
        ]
        const tx: any = {
            inventoryReservation: { findMany: jest.fn().mockResolvedValue([]) },
            salesHoldReallocation: {
                findMany: jest.fn().mockResolvedValue(open),
                update: jest.fn(),
                updateMany: jest.fn(),
            },
        }
        const service = new SalesReservationService({} as any, {} as any)

        await service.releaseOrder(tx, 'soA', actor, 'Khách hủy')

        const update = tx.salesHoldReallocation.update.mock.calls[0][0]
        expect(update.where).toEqual({ id: 'pb1' })
        expect(update.data.status).toBe(SalesHoldReallocationStatus.BACKFILLED)
        expect(update.data.waivedQty.toNumber()).toBe(20000)
        expect(tx.salesHoldReallocation.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    status: SalesHoldReallocationStatus.PLANNED,
                    OR: [{ donorSalesOrderId: 'soA' }, { recipientSalesOrderId: 'soA' }],
                },
            }),
        )
    })
})
