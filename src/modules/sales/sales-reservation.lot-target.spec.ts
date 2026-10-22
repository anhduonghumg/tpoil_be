import { Prisma, ReservationStatus, SalesOrderKind } from '@prisma/client'
import { SalesReservationService } from './sales-reservation.service'

/**
 * Giữ lại hàng cho đơn lô (hủy phiếu rút, "Giữ hàng lại", duyệt điều chỉnh) chỉ được giữ
 * phần khách CHƯA rút. Trước đây đích giữ là nguyên lượng đặt, nên phần đã rút bị giữ lần
 * nữa và tồn bị khóa ảo.
 */

const D = (value: number) => new Prisma.Decimal(value)

function makeService(options: {
    kind: SalesOrderKind
    orderedQty: number
    position?: { totalQty: number; issuedQty: number; adjustedQty: number }
    heldQty: number
    heldStatus?: ReservationStatus
    stock: number
    /** Đơn lấy 1 lần: dòng đã có lần xuất chính. */
    effectiveDeliveryLineId?: string | null
    postedQty?: number
    returnedQty?: number
}) {
    const reservedLines: Prisma.Decimal[] = []
    const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        salesOrder: {
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                id: 'so1',
                orderNo: 'BH1',
                kind: options.kind,
                orderDate: new Date('2026-09-01'),
                legalEntityId: 'le',
                customerPartyId: 'cust',
                legalEntity: { partyId: 'le-party' },
                lines: [
                    {
                        id: 'line1',
                        lineNo: 1,
                        productId: 'p1',
                        orderedActualQty: D(options.orderedQty),
                        orderedV15Qty: null,
                        supplySource: 'TP',
                        preferredSupplierPartyId: null,
                        product: { name: 'Dầu DO' },
                        issueWarehouse: { id: 'w1', name: 'Kho A', areaId: 'a1', legalEntity: { partyId: 'le-party' } },
                        receivingWarehouseArea: null,
                        purchaseAllocations: [],
                        effectiveDeliveryLineId: options.effectiveDeliveryLineId ?? null,
                        lotPosition: options.position
                            ? {
                                  totalQty: D(options.position.totalQty),
                                  issuedQty: D(options.position.issuedQty),
                                  adjustedQty: D(options.position.adjustedQty),
                              }
                            : null,
                    },
                ],
            }),
        },
        inventoryReservation: {
            findMany: jest.fn().mockImplementation(({ where }) => {
                const status = options.heldStatus ?? ReservationStatus.ACTIVE
                if (!options.heldQty || !where.status.in.includes(status)) return Promise.resolve([])
                return Promise.resolve([
                    {
                        id: 'res-master',
                        status,
                        lines: [
                            {
                                salesOrderLineId: 'line1',
                                activeActualQty: D(options.heldQty),
                                warehouse: { id: 'w1', name: 'Kho A' },
                                lot: null,
                            },
                        ],
                    },
                ])
            }),
            create: jest.fn().mockResolvedValue({ id: 'res-new' }),
        },
        inventoryReservationLine: {
            create: jest.fn().mockImplementation(({ data }) => {
                reservedLines.push(data.requestedActualQty)
                return Promise.resolve({ id: `rl${reservedLines.length}` })
            }),
        },
        documentSequence: { upsert: jest.fn().mockResolvedValue({ currentNo: 1 }) },
        // Đơn không chờ bù hàng: không có phiếu phân bổ lại nào đang mở.
        salesHoldReallocation: { findMany: jest.fn().mockResolvedValue([]) },
        salesDeliveryLine: {
            findMany: jest.fn().mockResolvedValue(
                options.postedQty
                    ? [
                          {
                              salesOrderLineId: 'line1',
                              actualQty: D(options.postedQty),
                              returnLines: options.returnedQty ? [{ actualQty: D(options.returnedQty) }] : [],
                          },
                      ]
                    : [],
            ),
        },
    }
    const inventory: any = { activateReservationLine: jest.fn().mockResolvedValue({}) }
    const events: any = { record: jest.fn().mockResolvedValue({}) }
    const service = new SalesReservationService(inventory, events)
    ;(service as any).fifoLots = jest.fn().mockResolvedValue([
        {
            availableQty: D(options.stock),
            warehouseId: 'w1',
            productId: 'p1',
            ownerPartyId: 'le-party',
            inventoryLotId: 'lot1',
            warehouse: { name: 'Kho A' },
            lot: { lotNo: 'L1', releaseCode: 'RC1', supplier: { id: 's1', code: 'S1', name: 'NCC 1' } },
        },
    ])
    const reservedTotal = () => reservedLines.reduce((sum, qty) => sum.plus(qty), D(0))
    return { service, tx, reservedTotal }
}

describe('SalesReservationService.reserveOrder — đích giữ hàng của đơn lô', () => {
    it('đơn lô đã rút 6.000/10.000 và đang giữ đủ 4.000 thì không giữ thêm', async () => {
        const { service, tx, reservedTotal } = makeService({
            kind: SalesOrderKind.LOT,
            orderedQty: 10000,
            position: { totalQty: 10000, issuedQty: 6000, adjustedQty: 0 },
            heldQty: 4000,
            stock: 100000,
        })
        const outcome = await service.reserveOrder(tx, 'so1', { userId: 'u1' } as any)
        expect(reservedTotal().toString()).toBe('0')
        expect(outcome.fullyReserved).toBe(true)
        expect(outcome.lines[0].requestedQty).toBe('4000')
    })

    it('trừ cả phần điều chỉnh giảm: chỉ bù đúng phần còn thiếu', async () => {
        const { service, tx, reservedTotal } = makeService({
            kind: SalesOrderKind.LOT,
            orderedQty: 10000,
            position: { totalQty: 10000, issuedQty: 6000, adjustedQty: 1000 },
            heldQty: 2000,
            stock: 100000,
        })
        await service.reserveOrder(tx, 'so1', { userId: 'u1' } as any)
        // Còn phải giữ 10.000 − 6.000 − 1.000 = 3.000; đang giữ 2.000 → giữ thêm 1.000.
        expect(reservedTotal().toString()).toBe('1000')
    })

    it('lượng đang giữ ở phiếu đã nhả một phần vẫn được tính là đã giữ', async () => {
        const { service, tx, reservedTotal } = makeService({
            kind: SalesOrderKind.LOT,
            orderedQty: 10000,
            position: { totalQty: 10000, issuedQty: 0, adjustedQty: 0 },
            heldQty: 10000,
            heldStatus: ReservationStatus.PARTIALLY_RELEASED,
            stock: 100000,
        })
        await service.reserveOrder(tx, 'so1', { userId: 'u1' } as any)
        expect(reservedTotal().toString()).toBe('0')
    })

    it('đơn lấy 1 lần đã xuất xong: không giữ lại theo lượng đặt (phần tăng có hàng giữ riêng)', async () => {
        const { service, tx, reservedTotal } = makeService({
            kind: SalesOrderKind.SINGLE,
            orderedQty: 10500,
            heldQty: 500,
            stock: 100000,
            effectiveDeliveryLineId: 'dl1',
            postedQty: 10000,
        })
        await service.reserveOrder(tx, 'so1', { userId: 'u1' } as any)
        expect(reservedTotal().toString()).toBe('0')
    })

    it('đơn đối ứng xuất nhiều lần: chỉ giữ phần chưa xuất (trừ cả phần khách đã trả)', async () => {
        const { service, tx, reservedTotal } = makeService({
            kind: SalesOrderKind.DAY_TRADE,
            orderedQty: 10000,
            heldQty: 0,
            stock: 100000,
            postedQty: 7000,
            returnedQty: 1000,
        })
        await service.reserveOrder(tx, 'so1', { userId: 'u1' } as any)
        // Còn phải giữ 10.000 − (7.000 − 1.000) = 4.000.
        expect(reservedTotal().toString()).toBe('4000')
    })

    it('đơn lấy 1 lần vẫn giữ theo lượng đặt như cũ', async () => {
        const { service, tx, reservedTotal } = makeService({
            kind: SalesOrderKind.SINGLE,
            orderedQty: 5000,
            heldQty: 2000,
            stock: 100000,
        })
        await service.reserveOrder(tx, 'so1', { userId: 'u1' } as any)
        expect(reservedTotal().toString()).toBe('3000')
    })
})
