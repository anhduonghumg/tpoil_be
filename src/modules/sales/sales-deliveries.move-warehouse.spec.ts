import { ConflictException } from '@nestjs/common'
import { Prisma, SalesDeliveryStatus } from '@prisma/client'
import { SalesDeliveriesService } from './sales-deliveries.service'

/**
 * Đơn đổi kho nhận bằng phiếu chuyển kho: lệnh xuất đang chờ phải đi theo hàng sang kho đến.
 * Trước đây chỉ dòng đơn đổi kho, lệnh xuất vẫn nằm ở kho cũ — nơi không còn hàng để xuất.
 */

const D = (value: number) => new Prisma.Decimal(value)

function makeService(options: {
    lines: Array<{ id: string; salesOrderLineId: string }>
    status?: SalesDeliveryStatus
    claimCount?: number
}) {
    const delivery = {
        id: 'd1',
        deliveryNo: 'XK-OLD',
        status: options.status ?? SalesDeliveryStatus.READY,
        version: 3,
        warehouseId: 'A',
        withdrawalRequestId: null,
        salesOrderAdjustmentId: null,
        plannedAt: new Date('2026-10-13'),
        vehiclePlate: '29C-1',
        driverName: 'Tài xế',
        vehicleId: null,
        driverId: null,
        salesOrder: { orderNo: 'BH1', orderDate: new Date('2026-10-01'), customer: { name: 'Khách A' } },
        lines: options.lines.map((line, index) => ({
            id: line.id,
            lineNo: index + 1,
            salesOrderLineId: line.salesOrderLineId,
            plannedActualQty: D(1000),
        })),
    }
    const tx: any = {
        salesDelivery: {
            findMany: jest.fn().mockResolvedValue([delivery]),
            updateMany: jest.fn().mockResolvedValue({ count: options.claimCount ?? 1 }),
            create: jest.fn().mockResolvedValue({ id: 'd-new', deliveryNo: 'XK26100002' }),
        },
        salesDeliveryLine: { update: jest.fn() },
        warehouse: { findUniqueOrThrow: jest.fn().mockResolvedValue({ name: 'Kho B' }) },
        documentSequence: { upsert: jest.fn().mockResolvedValue({ currentNo: 2 }) },
    }
    const outbox = { emit: jest.fn() }
    const events = { record: jest.fn() }
    const scope = { usersForWarehouse: jest.fn().mockResolvedValue(['kho-b']) }
    const service = new SalesDeliveriesService(
        {} as any,
        events as any,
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
    const move = (salesOrderLineIds: string[]) =>
        service.moveOpenDeliveriesToWarehouse(tx, {
            salesOrderId: 'so1',
            fromWarehouseId: 'A',
            toWarehouseId: 'B',
            salesOrderLineIds,
            reason: 'Đổi kho theo phiếu chuyển CK1',
        })
    return { move, tx, outbox, events, scope }
}

describe('SalesDeliveriesService.moveOpenDeliveriesToWarehouse', () => {
    it('lệnh chỉ gồm các dòng được chuyển thì đổi kho, đẩy version và báo kho mới', async () => {
        const { move, tx, outbox, scope } = makeService({ lines: [{ id: 'dl1', salesOrderLineId: 'ol1' }] })

        const result = await move(['ol1'])

        expect(result).toEqual({ moved: 1, split: 0 })
        expect(tx.salesDelivery.updateMany).toHaveBeenCalledWith({
            where: { id: 'd1', status: SalesDeliveryStatus.READY, version: 3 },
            data: { version: { increment: 1 }, warehouseId: 'B' },
        })
        expect(tx.salesDelivery.create).not.toHaveBeenCalled()
        expect(scope.usersForWarehouse).toHaveBeenCalledWith('B', expect.anything())
        const emitted = outbox.emit.mock.calls[0][0]
        expect(emitted.payload).toMatchObject({ entityId: 'd1', warehouseId: 'B', sourceVersion: 4 })
    })

    it('lệnh còn dòng ở lại kho cũ thì tách dòng được chuyển sang lệnh mới ở kho đến', async () => {
        const { move, tx, outbox } = makeService({
            lines: [
                { id: 'dl1', salesOrderLineId: 'ol1' },
                { id: 'dl2', salesOrderLineId: 'ol2' },
            ],
        })

        const result = await move(['ol2'])

        expect(result).toEqual({ moved: 0, split: 1 })
        // Lệnh cũ ở lại kho A, chỉ đẩy version.
        expect(tx.salesDelivery.updateMany).toHaveBeenCalledWith({
            where: { id: 'd1', status: SalesDeliveryStatus.READY, version: 3 },
            data: { version: { increment: 1 } },
        })
        expect(tx.salesDelivery.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ warehouseId: 'B', status: SalesDeliveryStatus.READY, salesOrderId: 'so1' }),
            }),
        )
        expect(tx.salesDeliveryLine.update).toHaveBeenCalledTimes(1)
        expect(tx.salesDeliveryLine.update).toHaveBeenCalledWith({
            where: { id: 'dl2' },
            data: { salesDeliveryId: 'd-new', lineNo: 1 },
        })
        expect(outbox.emit.mock.calls[0][0].payload).toMatchObject({ entityId: 'd-new', warehouseId: 'B' })
    })

    it('lệnh kho đã trả về cho Sale vẫn đổi kho nhưng không báo việc cho kho mới', async () => {
        const { move, outbox } = makeService({
            lines: [{ id: 'dl1', salesOrderLineId: 'ol1' }],
            status: SalesDeliveryStatus.RETURNED,
        })

        await move(['ol1'])
        expect(outbox.emit).not.toHaveBeenCalled()
    })

    it('kho vừa xử lý lệnh đúng lúc nhận chuyển thì dừng, không dời lệnh đã đổi', async () => {
        const { move, tx } = makeService({ lines: [{ id: 'dl1', salesOrderLineId: 'ol1' }], claimCount: 0 })

        await expect(move(['ol1'])).rejects.toBeInstanceOf(ConflictException)
        expect(tx.salesDeliveryLine.update).not.toHaveBeenCalled()
    })
})
