import { Prisma, SalesDeliveryStatus, SalesReturnStatus } from '@prisma/client'
import { SalesReturnsService } from './sales-returns.service'
import { syncAdjustmentWarehouseState } from './sales-adjustment-progress'

const D = (value: number) => new Prisma.Decimal(value)
const actor = { userId: 'kho1', permissions: [], scopes: [] } as any

function makeService(tx: any) {
    const issuePosting = { postReturn: jest.fn() }
    const invoices = { createAdjustmentDrafts: jest.fn() }
    const orderStatus = { recompute: jest.fn() }
    const outbox = { emit: jest.fn() }
    const scope = {
        usersForWarehouse: jest.fn().mockResolvedValue(['kho1']),
        assertCanAct: jest.fn(),
        allowedWarehouseIds: jest.fn().mockReturnValue(null),
    }
    const service = new SalesReturnsService(
        { $transaction: (fn: any) => fn(tx) } as any,
        { record: jest.fn() } as any,
        scope as any,
        issuePosting as any,
        orderStatus as any,
        invoices as any,
        outbox as any,
    )
    jest.spyOn(service, 'detail').mockResolvedValue({ id: 'r1' } as any)
    return { service, issuePosting, invoices, orderStatus, outbox }
}

describe('SalesReturnsService.createForAdjustment', () => {
    function makeTx(deliveryLines: Array<{ id: string; deliveryId: string; actual: number; taken?: number; deliveredAt: string }>) {
        const created: any[] = []
        const tx: any = {
            salesDeliveryLine: {
                findMany: jest.fn().mockResolvedValue(
                    deliveryLines.map((line) => ({
                        id: line.id,
                        actualQty: D(line.actual),
                        delivery: { id: line.deliveryId, warehouseId: `w-${line.deliveryId}`, deliveredAt: new Date(line.deliveredAt) },
                        returnLines: line.taken
                            ? [{ requestedActualQty: D(line.taken), actualQty: null, salesReturn: { status: SalesReturnStatus.PENDING } }]
                            : [],
                    })),
                ),
            },
            salesOrder: { findUniqueOrThrow: jest.fn().mockResolvedValue({ orderNo: 'BH1', customer: { name: 'Khách A' } }) },
            documentSequence: { upsert: jest.fn().mockResolvedValue({ currentNo: 1 }) },
            salesReturn: {
                create: jest.fn().mockImplementation(({ data }) => {
                    created.push(data)
                    return Promise.resolve({ id: `r${created.length}`, returnNo: `NT${created.length}`, warehouse: { name: 'Kho' } })
                }),
            },
        }
        return { tx, created }
    }

    it('một lệnh xuất: tạo một phiếu nhập trả đúng phần giảm, báo kho', async () => {
        const { tx, created } = makeTx([{ id: 'dl1', deliveryId: 'd1', actual: 10000, deliveredAt: '2026-09-20' }])
        const { service, outbox } = makeService(tx)
        await service.createForAdjustment(tx, {
            salesOrderId: 'so1',
            salesOrderAdjustmentId: 'adj1',
            adjustmentNo: 'DCBH1',
            reason: 'Khách giảm',
            lines: [{ salesOrderLineId: 'ol1', lineNo: 1, qty: D(500) }],
            actor,
        })
        expect(created).toHaveLength(1)
        expect(created[0]).toEqual(
            expect.objectContaining({
                salesDeliveryId: 'd1',
                warehouseId: 'w-d1',
                salesOrderAdjustmentId: 'adj1',
                lines: { create: [expect.objectContaining({ salesDeliveryLineId: 'dl1', requestedActualQty: D(500) })] },
            }),
        )
        expect(outbox.emit).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'sales.return.requested' }), tx)
    })

    it('trừ phần đang chờ trả; không đủ thì báo lỗi rõ', async () => {
        const { tx } = makeTx([{ id: 'dl1', deliveryId: 'd1', actual: 1000, taken: 800, deliveredAt: '2026-09-20' }])
        const { service } = makeService(tx)
        await expect(
            service.createForAdjustment(tx, {
                salesOrderId: 'so1',
                salesOrderAdjustmentId: 'adj1',
                adjustmentNo: 'DCBH1',
                reason: 'x',
                lines: [{ salesOrderLineId: 'ol1', lineNo: 1, qty: D(300) }],
                actor,
            }),
        ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'SALES_ADJUSTMENT_RETURN_EXCEEDS_ISSUED' }) })
    })

    it('trải qua nhiều lệnh xuất (mới nhất trước), mỗi lệnh một phiếu', async () => {
        const { tx, created } = makeTx([
            { id: 'dl-old', deliveryId: 'd-old', actual: 400, deliveredAt: '2026-09-01' },
            { id: 'dl-new', deliveryId: 'd-new', actual: 300, deliveredAt: '2026-09-10' },
        ])
        const { service } = makeService(tx)
        await service.createForAdjustment(tx, {
            salesOrderId: 'so1',
            salesOrderAdjustmentId: 'adj1',
            adjustmentNo: 'DCBH1',
            reason: 'x',
            lines: [{ salesOrderLineId: 'ol1', lineNo: 1, qty: D(500) }],
            actor,
        })
        expect(created.map((row) => [row.salesDeliveryId, row.lines.create[0].requestedActualQty.toString()])).toEqual([
            ['d-new', '300'],
            ['d-old', '200'],
        ])
    })
})

describe('SalesReturnsService.confirm', () => {
    function makeTx() {
        return {
            $queryRaw: jest.fn(),
            salesReturn: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'r1',
                    returnNo: 'NT1',
                    status: SalesReturnStatus.PENDING,
                    version: 1,
                    note: null,
                    warehouseId: 'w1',
                    salesOrderId: 'so1',
                    salesOrderAdjustmentId: 'adj1',
                    warehouse: { name: 'Kho A' },
                    salesOrder: { id: 'so1', orderNo: 'BH1', customer: { name: 'Khách A' } },
                    salesOrderAdjustment: { requestedById: 'sale' },
                    lines: [
                        {
                            id: 'rl1',
                            lineNo: 1,
                            salesOrderLineId: 'ol1',
                            orderLine: { orderedActualQty: D(10000), orderedV15Qty: null },
                        },
                    ],
                }),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            salesReturnLine: { update: jest.fn() },
            salesOrderLine: { update: jest.fn() },
            salesOrderAdjustment: {
                findUniqueOrThrow: jest.fn().mockResolvedValue({
                    requiresWarehouseCorrection: true,
                    requiresInvoiceCorrection: true,
                    invoiceCorrectedAt: null,
                    warehouseCorrectedAt: null,
                    appliedAt: null,
                    deliveries: [],
                    returns: [{ status: SalesReturnStatus.POSTED }],
                }),
                update: jest.fn(),
            },
        } as any
    }

    it('lượng đặt giảm đúng SỐ THỰC NHẬN, rồi dựng hóa đơn điều chỉnh khi kho xong', async () => {
        const tx = makeTx()
        const { service, issuePosting, invoices } = makeService(tx)
        await service.confirm('r1', { lines: [{ salesReturnLineId: 'rl1', actualQty: 480 }] } as any, actor)
        expect(issuePosting.postReturn).toHaveBeenCalled()
        expect(tx.salesOrderLine.update).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: 'ol1' }, data: expect.objectContaining({ orderedActualQty: D(9520) }) }),
        )
        expect(invoices.createAdjustmentDrafts).toHaveBeenCalledWith('adj1', actor)
    })

    it('thiếu số thực nhận của một dòng thì báo lỗi', async () => {
        const tx = makeTx()
        const { service } = makeService(tx)
        await expect(service.confirm('r1', { lines: [] } as any, actor)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'SALES_RETURN_LINE_MISSING' }),
        })
    })
})

describe('syncAdjustmentWarehouseState', () => {
    function makeTx(state: {
        deliveries: SalesDeliveryStatus[]
        returns: SalesReturnStatus[]
        requiresInvoiceCorrection?: boolean
    }) {
        return {
            salesOrderAdjustment: {
                findUniqueOrThrow: jest.fn().mockResolvedValue({
                    requiresWarehouseCorrection: true,
                    requiresInvoiceCorrection: state.requiresInvoiceCorrection ?? false,
                    invoiceCorrectedAt: null,
                    warehouseCorrectedAt: null,
                    appliedAt: null,
                    deliveries: state.deliveries.map((status) => ({ status })),
                    returns: state.returns.map((status) => ({ status })),
                }),
                update: jest.fn(),
            },
        } as any
    }

    it('còn lệnh bổ sung chưa xuất: chưa xong phần kho', async () => {
        const tx = makeTx({ deliveries: [SalesDeliveryStatus.READY], returns: [] })
        expect(await syncAdjustmentWarehouseState(tx, 'adj1')).toEqual({ warehouseDone: false, needsInvoiceDraft: false })
    })

    it('xuất bổ sung xong, không có hóa đơn phải chỉnh: phiếu "Đã áp dụng"', async () => {
        const tx = makeTx({ deliveries: [SalesDeliveryStatus.VOIDED, SalesDeliveryStatus.POSTED], returns: [] })
        expect(await syncAdjustmentWarehouseState(tx, 'adj1')).toEqual({ warehouseDone: true, needsInvoiceDraft: false })
        expect(tx.salesOrderAdjustment.update).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ warehouseCorrectedAt: expect.any(Date), appliedAt: expect.any(Date) }),
            }),
        )
    })

    it('nhập trả xong mà đã có hóa đơn: báo cần dựng hóa đơn điều chỉnh, chưa "Đã áp dụng"', async () => {
        const tx = makeTx({ deliveries: [], returns: [SalesReturnStatus.POSTED], requiresInvoiceCorrection: true })
        expect(await syncAdjustmentWarehouseState(tx, 'adj1')).toEqual({ warehouseDone: true, needsInvoiceDraft: true })
        expect(tx.salesOrderAdjustment.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ appliedAt: null }) }),
        )
    })

    it('khách đổi ý, phiếu nhập trả bị hủy: phần kho coi như xong', async () => {
        const tx = makeTx({ deliveries: [], returns: [SalesReturnStatus.CANCELLED] })
        expect((await syncAdjustmentWarehouseState(tx, 'adj1')).warehouseDone).toBe(true)
    })
})
