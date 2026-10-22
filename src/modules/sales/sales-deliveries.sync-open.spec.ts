import { ConflictException } from '@nestjs/common'
import { Prisma, SalesDeliveryStatus } from '@prisma/client'
import { SalesDeliveriesService } from './sales-deliveries.service'

/**
 * Điều chỉnh đơn TRƯỚC khi xuất: lệnh xuất đang chờ kho phải mang lượng mới và kho phải được
 * báo lại; kho vừa xác nhận xuất đúng lúc đó thì dừng, không sửa lên lệnh đã ghi nhận.
 */

const D = (value: number) => new Prisma.Decimal(value)
const actor = { userId: 'u1', permissions: [], scopes: [] } as any

function makeService(options: {
    openDeliveries: Array<{ id: string; status: SalesDeliveryStatus; plannedQty: number }>
    heldQty: number
    claimCount?: number
}) {
    const tx: any = {
        salesDelivery: {
            findMany: jest.fn().mockResolvedValue(
                options.openDeliveries.map((delivery) => ({
                    id: delivery.id,
                    deliveryNo: `XK-${delivery.id}`,
                    status: delivery.status,
                    version: 3,
                    warehouseId: 'w1',
                    vehiclePlate: '29C-1',
                    warehouse: { name: 'Kho A' },
                    salesOrder: { orderNo: 'BH1', customer: { name: 'Khách A' } },
                    lines: [{ id: `${delivery.id}-l1`, salesOrderLineId: 'ol1', plannedActualQty: D(delivery.plannedQty) }],
                })),
            ),
            updateMany: jest.fn().mockResolvedValue({ count: options.claimCount ?? 1 }),
        },
        inventoryReservationLine: {
            findMany: jest.fn().mockResolvedValue([
                { salesOrderLineId: 'ol1', activeActualQty: D(options.heldQty), activeV15Qty: null },
            ]),
        },
        salesDeliveryLine: { update: jest.fn() },
    }
    const outbox = { emit: jest.fn() }
    const scope = { usersForWarehouse: jest.fn().mockResolvedValue(['kho1']) }
    const service = new SalesDeliveriesService(
        {} as any,
        { record: jest.fn() } as any,
        {} as any,
        scope as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        outbox as any,
        {} as any, // invoices
    )
    jest.spyOn(service, 'createForOrder').mockResolvedValue([{ id: 'new' }] as any)
    return { service, tx, outbox }
}

describe('SalesDeliveriesService.syncOpenDeliveriesWithOrder', () => {
    it('đổi lượng trên lệnh đang chờ kho, đẩy version và báo lại kho', async () => {
        const { service, tx, outbox } = makeService({
            openDeliveries: [{ id: 'd1', status: SalesDeliveryStatus.READY, plannedQty: 10000 }],
            heldQty: 12000,
        })
        const result = await service.syncOpenDeliveriesWithOrder(tx, 'so1', actor, { createIfMissing: false })
        expect(result.revised).toBe(1)
        expect(tx.salesDelivery.updateMany).toHaveBeenCalledWith({
            where: { id: 'd1', status: SalesDeliveryStatus.READY, version: 3 },
            data: { version: { increment: 1 } },
        })
        expect(tx.salesDeliveryLine.update).toHaveBeenCalledWith({
            where: { id: 'd1-l1' },
            data: { plannedActualQty: D(12000), plannedV15Qty: null },
        })
        // Báo theo version mới để kho nhận được một thông báo mới, không bị gộp với cái cũ.
        expect(outbox.emit).toHaveBeenCalledWith(
            expect.objectContaining({ dedupeKey: expect.stringContaining(':d1:v4') }),
            tx,
        )
    })

    it('lượng không đổi thì không đụng tới lệnh', async () => {
        const { service, tx, outbox } = makeService({
            openDeliveries: [{ id: 'd1', status: SalesDeliveryStatus.READY, plannedQty: 10000 }],
            heldQty: 10000,
        })
        expect((await service.syncOpenDeliveriesWithOrder(tx, 'so1', actor, { createIfMissing: false })).revised).toBe(0)
        expect(tx.salesDelivery.updateMany).not.toHaveBeenCalled()
        expect(outbox.emit).not.toHaveBeenCalled()
    })

    it('lệnh đã trả về kinh doanh: vẫn sửa lượng nhưng không báo kho', async () => {
        const { service, tx, outbox } = makeService({
            openDeliveries: [{ id: 'd1', status: SalesDeliveryStatus.RETURNED, plannedQty: 10000 }],
            heldQty: 9000,
        })
        await service.syncOpenDeliveriesWithOrder(tx, 'so1', actor, { createIfMissing: false })
        expect(tx.salesDeliveryLine.update).toHaveBeenCalled()
        expect(outbox.emit).not.toHaveBeenCalled()
    })

    it('kho vừa xác nhận xuất đúng lúc đó: báo xung đột, không sửa lượng', async () => {
        const { service, tx } = makeService({
            openDeliveries: [{ id: 'd1', status: SalesDeliveryStatus.READY, plannedQty: 10000 }],
            heldQty: 12000,
            claimCount: 0,
        })
        await expect(
            service.syncOpenDeliveriesWithOrder(tx, 'so1', actor, { createIfMissing: false }),
        ).rejects.toBeInstanceOf(ConflictException)
        expect(tx.salesDeliveryLine.update).not.toHaveBeenCalled()
    })

    it('chưa có lệnh nào: chỉ tạo khi được yêu cầu', async () => {
        const off = makeService({ openDeliveries: [], heldQty: 10000 })
        expect(await off.service.syncOpenDeliveriesWithOrder(off.tx, 'so1', actor, { createIfMissing: false })).toEqual({
            revised: 0,
            created: 0,
        })
        const on = makeService({ openDeliveries: [], heldQty: 10000 })
        expect(await on.service.syncOpenDeliveriesWithOrder(on.tx, 'so1', actor, { createIfMissing: true })).toEqual({
            revised: 0,
            created: 1,
        })
    })
})
