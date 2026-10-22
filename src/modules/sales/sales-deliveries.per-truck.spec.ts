import { Prisma } from '@prisma/client'
import { SalesDeliveriesService } from './sales-deliveries.service'

/**
 * Đơn gộp từ "Đơn 1, 2, 3…" của khách: nhiều xe cùng lấy ở một kho. Mỗi xe phải có lệnh
 * xuất riêng mang đúng BKS của nó, không dồn cả đơn vào một lệnh một biển số.
 */

const D = (value: number) => new Prisma.Decimal(value)
const actor = { userId: 'u1', permissions: [], scopes: [] } as any
const warehouse = { id: 'w1', code: 'KA', name: 'Kho A', legalEntity: { partyId: 'tp' } }

function orderLine(id: string, lineNo: number, plate: string | null, driver: string | null) {
    return { id, lineNo, issueWarehouse: warehouse, vehiclePlate: plate, driverName: driver, product: { name: 'DO' } }
}

function makeService(lines: any[]) {
    const tx: any = {
        salesDelivery: {
            count: jest.fn().mockResolvedValue(0),
            create: jest.fn().mockImplementation(({ data }: any) => ({ id: `d-${data.vehiclePlate}`, deliveryNo: 'XK' })),
        },
        salesOrder: {
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                orderNo: 'BH1',
                orderDate: new Date('2026-10-22'),
                customer: { name: 'Thụy Dương' },
                lines,
                reservations: [
                    {
                        lines: lines.map((line) => ({
                            salesOrderLineId: line.id,
                            activeActualQty: D(10),
                            activeV15Qty: null,
                        })),
                    },
                ],
            }),
        },
        documentSequence: { upsert: jest.fn().mockResolvedValue({ currentNo: 1 }) },
    }
    const service = new SalesDeliveriesService(
        {} as any,
        { record: jest.fn() } as any,
        {} as any,
        { usersForWarehouse: jest.fn().mockResolvedValue([]) } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { emit: jest.fn() } as any,
        {} as any,
    )
    return { service, tx }
}

describe('SalesDeliveriesService.createForOrder — một lệnh xuất cho mỗi xe', () => {
    it('ba xe cùng kho thành ba lệnh, mỗi lệnh đúng BKS/lái xe của nó', async () => {
        const { service, tx } = makeService([
            orderLine('l1', 1, '29C-11111', 'An'),
            orderLine('l2', 2, '29C-22222', 'Bình'),
            orderLine('l3', 3, '29C-33333', 'Cường'),
        ])

        const created = await service.createForOrder(tx, 'so1', actor)

        expect(created).toHaveLength(3)
        expect(tx.salesDelivery.create.mock.calls.map(([call]: any) => [call.data.vehiclePlate, call.data.driverName])).toEqual([
            ['29C-11111', 'An'],
            ['29C-22222', 'Bình'],
            ['29C-33333', 'Cường'],
        ])
    })

    it('hai mặt hàng trên cùng một xe vẫn chung một lệnh (BKS viết khác kiểu cũng nhận ra)', async () => {
        const { service, tx } = makeService([
            orderLine('l1', 1, '29C-11111', 'An'),
            orderLine('l2', 2, '29c 111.11', 'An'),
        ])

        const created = await service.createForOrder(tx, 'so1', actor)

        expect(created).toHaveLength(1)
        expect(tx.salesDelivery.create.mock.calls[0][0].data.lines.create).toHaveLength(2)
    })
})
