import { Prisma, SalesHoldReallocationStatus } from '@prisma/client'
import { SalesHoldReallocationService } from './sales-hold-reallocation.service'

/**
 * Khi đơn B được duyệt, kế hoạch lấy hàng đang giữ của đơn A được thực hiện trong cùng giao
 * dịch: nhả lượng giữ của A (phiếu giữ của A vẫn còn hiệu lực để bù sau), giữ ngay đúng lô
 * đó cho B, và chụp giá vốn lô làm mốc so sánh khi bù.
 */

const D = (value: number) => new Prisma.Decimal(value)
const actor = { userId: 'manager', permissions: [] } as any

function makeService(options: { plannedQty: number; donorHeld: Array<{ id: string; lotId: string; qty: number }> }) {
    const plan = {
        id: 'pb1',
        reallocationNo: 'PB26100001',
        donorSalesOrderId: 'soA',
        donorSalesOrderLineId: 'lineA',
        recipientSalesOrderId: 'soB',
        recipientSalesOrderLineId: 'lineB',
        plannedQty: D(options.plannedQty),
        donorOrder: { id: 'soA', orderNo: 'DL-A', createdById: 'saleA', submittedById: null, customer: { name: 'Khách A' } },
        recipientOrder: {
            id: 'soB',
            orderNo: 'DB-B',
            orderDate: new Date('2026-10-05'),
            legalEntityId: 'le',
            customerPartyId: 'custB',
        },
    }
    const createdReservationLines: any[] = []
    const reallocationLines: any[] = []
    const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        salesHoldReallocation: {
            findMany: jest.fn().mockResolvedValue([plan]),
            update: jest.fn(),
        },
        salesHoldReallocationLine: {
            create: jest.fn().mockImplementation(({ data }) => {
                reallocationLines.push(data)
                return Promise.resolve(data)
            }),
        },
        salesOrderLine: {
            findUnique: jest.fn().mockResolvedValue({
                id: 'lineB',
                salesOrderId: 'soB',
                productId: 'P',
                supplySource: 'TP',
                preferredSupplierPartyId: null,
                issueWarehouseId: 'K1',
                receivingWarehouseAreaId: null,
                orderedActualQty: D(30000),
                product: { name: 'Dầu DO' },
                salesOrder: { id: 'soB', orderNo: 'DB-B', kind: 'SINGLE', status: 'CONFIRMED', legalEntity: { partyId: 'O' } },
            }),
        },
        inventoryReservationLine: {
            findMany: jest.fn().mockResolvedValue(
                options.donorHeld.map((held) => ({
                    id: held.id,
                    warehouseId: 'K1',
                    productId: 'P',
                    ownerPartyId: 'O',
                    inventoryLotId: held.lotId,
                    salesOrderLineId: 'lineA',
                    activeActualQty: D(held.qty),
                    activeV15Qty: null,
                    lot: { id: held.lotId, lotNo: held.lotId, receivedAt: new Date('2026-09-01') },
                    warehouse: { id: 'K1', name: 'Kho K1' },
                    salesOrderLine: { id: 'lineA', salesOrder: { id: 'soA', orderNo: 'DL-A' } },
                })),
            ),
            create: jest.fn().mockImplementation(({ data }) => {
                const row = { id: `new-${createdReservationLines.length + 1}`, ...data }
                createdReservationLines.push(row)
                return Promise.resolve(row)
            }),
        },
        inventoryReservation: { create: jest.fn().mockResolvedValue({ id: 'res-B' }) },
    }
    const inventory = {
        releaseReservationLine: jest.fn().mockResolvedValue({}),
        activateReservationLine: jest.fn().mockResolvedValue({}),
    }
    const reservations = {
        nextReservationNo: jest.fn().mockResolvedValue('GH26100009'),
        lotUnitCost: jest.fn().mockResolvedValue({ unitCost: D(18000), isProvisional: false }),
    }
    const orderStatus = { recompute: jest.fn() }
    const events = { record: jest.fn() }
    const outbox = { emit: jest.fn() }
    const service = new SalesHoldReallocationService(
        {} as any,
        inventory as any,
        reservations as any,
        {} as any,
        orderStatus as any,
        events as any,
        outbox as any,
    )
    return { service, tx, inventory, orderStatus, events, outbox, createdReservationLines, reallocationLines }
}

describe('SalesHoldReallocationService.executePlans', () => {
    it('chuyển đúng lô từ đơn bị lấy sang đơn nhận và chụp giá vốn lô', async () => {
        const { service, tx, inventory, orderStatus, events, outbox, createdReservationLines, reallocationLines } =
            makeService({ plannedQty: 30000, donorHeld: [{ id: 'holdA', lotId: 'L1', qty: 60000 }] })

        const result = await service.executePlans(tx, 'soB', actor)

        expect(result.donorOrderIds).toEqual(['soA'])
        // Nhả 30.000 của đơn A nhưng giữ phiếu giữ của A còn hiệu lực để bù sau.
        const release = inventory.releaseReservationLine.mock.calls[0][1]
        expect(release.reservationLineId).toBe('holdA')
        expect(new Prisma.Decimal(release.actualQty).toNumber()).toBe(30000)
        expect(release.keepReservationOpen).toBe(true)
        // Giữ ngay đúng lô đó cho dòng đơn B.
        expect(createdReservationLines).toHaveLength(1)
        expect(createdReservationLines[0]).toMatchObject({
            reservationId: 'res-B',
            salesOrderLineId: 'lineB',
            inventoryLotId: 'L1',
            warehouseId: 'K1',
        })
        expect(inventory.activateReservationLine).toHaveBeenCalledTimes(1)
        // Phiếu ghi lô đã lấy kèm giá vốn lúc lấy, và chuyển sang chờ bù.
        expect(reallocationLines[0]).toMatchObject({ reallocationId: 'pb1', inventoryLotId: 'L1' })
        expect(reallocationLines[0].unitCost.toNumber()).toBe(18000)
        expect(tx.salesHoldReallocation.update).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: 'pb1' },
                data: expect.objectContaining({ status: SalesHoldReallocationStatus.PENDING_BACKFILL }),
            }),
        )
        expect(orderStatus.recompute).toHaveBeenCalledWith(tx, 'soA')
        expect(events.record.mock.calls.map((call) => call[1].eventType)).toEqual([
            'HOLD_REALLOCATED_OUT',
            'HOLD_REALLOCATED_IN',
        ])
        // Sale của đơn bị lấy được báo ngay là khách của họ đang chờ bù.
        const notice = outbox.emit.mock.calls[0][0]
        expect(notice.eventType).toBe('sales.order.hold_reallocated')
        expect(notice.payload).toMatchObject({ orderNo: 'DL-A', recipientOrderNo: 'DB-B', recipientUserIds: ['saleA'] })
    })

    it('lấy qua nhiều lô theo thứ tự lô cũ trước', async () => {
        const { service, tx, reallocationLines } = makeService({
            plannedQty: 30000,
            donorHeld: [
                { id: 'hold1', lotId: 'L1', qty: 20000 },
                { id: 'hold2', lotId: 'L2', qty: 40000 },
            ],
        })

        await service.executePlans(tx, 'soB', actor)

        expect(reallocationLines.map((line) => [line.inventoryLotId, line.actualQty.toNumber()])).toEqual([
            ['L1', 20000],
            ['L2', 10000],
        ])
    })

    it('đơn bị lấy không còn đủ hàng giữ thì chặn duyệt, không chuyển gì', async () => {
        const { service, tx, inventory } = makeService({
            plannedQty: 30000,
            donorHeld: [{ id: 'holdA', lotId: 'L1', qty: 10000 }],
        })

        await expect(service.executePlans(tx, 'soB', actor)).rejects.toMatchObject({
            response: { code: 'HOLD_REALLOCATION_DONOR_INSUFFICIENT' },
        })
        expect(inventory.releaseReservationLine).not.toHaveBeenCalled()
        expect(tx.salesHoldReallocation.update).not.toHaveBeenCalled()
    })

    it('đơn không có kế hoạch lấy hàng thì không làm gì', async () => {
        const { service, tx, inventory } = makeService({ plannedQty: 30000, donorHeld: [] })
        tx.salesHoldReallocation.findMany.mockResolvedValue([])

        expect(await service.executePlans(tx, 'soB', actor)).toEqual({ donorOrderIds: [] })
        expect(inventory.releaseReservationLine).not.toHaveBeenCalled()
    })
})
