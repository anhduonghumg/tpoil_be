import { Prisma, SalesInvoiceStatus, SalesOrderKind, SalesOrderStatus } from '@prisma/client'
import { SalesOrderAdjustmentsService } from './sales-order-adjustments.service'

/**
 * Duyệt phiếu điều chỉnh khi hàng CHƯA xuất (dòng 1) và khi chỉ đổi giá (dòng 4).
 */

const D = (value: number) => new Prisma.Decimal(value)
const actor = { userId: 'approver', permissions: [] } as any

function makeService(options: {
    kind?: SalesOrderKind
    status?: SalesOrderStatus
    qtyFrom?: number
    qtyTo?: number
    priceFrom?: number
    priceTo?: number
    fullyReserved?: boolean
    issuedInvoice?: boolean
    /** Dòng đã xuất bao nhiêu (lệnh xuất đã ghi nhận). */
    postedQty?: number
    supplementaryShortage?: number
}) {
    const quantityChanged = options.qtyTo !== undefined && options.qtyTo !== options.qtyFrom
    const unitPriceChanged = options.priceTo !== undefined && options.priceTo !== options.priceFrom
    const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        salesOrderAdjustment: {
            findUnique: jest
                .fn()
                // lần 1: đọc đầu phiếu; lần 2: đọc đầy đủ
                .mockResolvedValueOnce({ salesOrderId: 'so1', requestedById: 'sale' })
                .mockResolvedValueOnce({
                    id: 'adj1',
                    adjustmentNo: 'DCBH1',
                    reason: 'Khách đổi lượng',
                    salesOrderId: 'so1',
                    requestedById: 'sale',
                    supplementaryVehiclePlate: '29C-99999',
                    supplementaryDriverName: null,
                    lines: [
                        {
                            salesOrderLineId: 'ol1',
                            quantityChanged,
                            unitPriceChanged,
                            adjustedQty: D(options.qtyTo ?? options.qtyFrom ?? 10000),
                            adjustedUnitPrice: D(options.priceTo ?? options.priceFrom ?? 20000),
                            orderLine: {
                                lineNo: 1,
                                orderedActualQty: D(options.qtyFrom ?? 10000),
                                orderedV15Qty: null,
                            },
                        },
                    ],
                    salesOrder: {
                        orderNo: 'BH1',
                        kind: options.kind ?? SalesOrderKind.SINGLE,
                        status: options.status ?? SalesOrderStatus.RESERVED,
                        approvedAt: new Date(),
                        customer: { name: 'Khách A' },
                        deliveries: options.postedQty
                            ? [
                                  {
                                      warehouseId: 'w1',
                                      deliveredAt: new Date('2026-09-20'),
                                      vehiclePlate: '29C-11111',
                                      driverName: 'Lái A',
                                      lines: [{ salesOrderLineId: 'ol1', actualQty: D(options.postedQty), ownerPartyId: 'owner' }],
                                  },
                              ]
                            : [],
                        withdrawals: [],
                        invoices: options.issuedInvoice ? [{ id: 'inv1', status: SalesInvoiceStatus.ISSUED }] : [],
                    },
                }),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            update: jest.fn(),
        },
        salesOrderLine: { update: jest.fn() },
        salesInvoice: { updateMany: jest.fn() },
        salesLotPosition: { updateMany: jest.fn() },
    }
    const reservations = {
        reserveForSupplementary: jest
            .fn()
            .mockResolvedValue({ reservationId: 'res-sup', shortageQty: D(options.supplementaryShortage ?? 0) }),
        resizeOrderLine: jest.fn(),
        trimLotMaster: jest.fn(),
        reserveOrder: jest.fn().mockResolvedValue({
            fullyReserved: options.fullyReserved ?? true,
            lines: [
                {
                    productName: 'Dầu DO',
                    warehouseName: 'Kho A',
                    shortageQty: options.fullyReserved === false ? '2000' : '0',
                },
            ],
        }),
    }
    const deliveries = {
        syncOpenDeliveriesWithOrder: jest.fn().mockResolvedValue({ revised: 1, created: 0 }),
        createSupplementary: jest.fn().mockResolvedValue({ id: 'd-sup' }),
    }
    const invoices = { createAdjustmentDrafts: jest.fn().mockResolvedValue({ corrected: false, invoices: [] }) }
    const returns = { createForAdjustment: jest.fn(), returnableQty: jest.fn() }
    const service = new SalesOrderAdjustmentsService(
        { $transaction: (fn: any) => fn(tx) } as any,
        reservations as any,
        { recompute: jest.fn() } as any,
        { balanceForLine: jest.fn().mockResolvedValue(null) } as any,
        deliveries as any,
        invoices as any,
        returns as any,
        { record: jest.fn() } as any,
        { emit: jest.fn() } as any,
    )
    jest.spyOn(service, 'detail').mockResolvedValue({ id: 'adj1' } as any)
    return { service, tx, reservations, deliveries, invoices, returns }
}

describe('SalesOrderAdjustmentsService.approve — hàng đã xuất', () => {
    it('tăng: giữ phần tăng tại kho đã xuất rồi tạo lệnh xuất bổ sung, lượng đặt tăng ngay', async () => {
        const { service, tx, reservations, deliveries, invoices } = makeService({
            status: SalesOrderStatus.DELIVERED,
            qtyFrom: 10000,
            qtyTo: 10500,
            postedQty: 10000,
            issuedInvoice: true,
        })
        await service.approve('adj1', {} as any, actor)
        expect(reservations.reserveForSupplementary).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({ salesOrderLineId: 'ol1', warehouseId: 'w1', ownerPartyId: 'owner', qty: D(500) }),
        )
        expect(deliveries.createSupplementary).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({
                warehouseId: 'w1',
                vehiclePlate: '29C-99999',
                driverName: 'Lái A',
                lines: [expect.objectContaining({ salesOrderLineId: 'ol1', qty: D(500) })],
            }),
        )
        expect(tx.salesOrderLine.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ orderedActualQty: D(10500) }) }),
        )
        // Hóa đơn chỉ dựng sau khi kho xác nhận xuất bổ sung, theo số thực xuất.
        expect(invoices.createAdjustmentDrafts).not.toHaveBeenCalled()
        expect(tx.salesOrderAdjustment.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ requiresWarehouseCorrection: true, appliedAt: null }) }),
        )
    })

    it('tăng mà kho đã xuất không đủ tồn: chặn duyệt', async () => {
        const { service, deliveries } = makeService({
            status: SalesOrderStatus.DELIVERED,
            qtyFrom: 10000,
            qtyTo: 10500,
            postedQty: 10000,
            supplementaryShortage: 200,
        })
        await expect(service.approve('adj1', {} as any, actor)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'SALES_ADJUSTMENT_STOCK_INSUFFICIENT' }),
        })
        expect(deliveries.createSupplementary).not.toHaveBeenCalled()
    })

    it('giảm: tạo phiếu nhập trả, lượng đặt CHƯA giảm (giảm theo số thực nhận khi kho xác nhận)', async () => {
        const { service, tx, returns } = makeService({
            status: SalesOrderStatus.DELIVERED,
            qtyFrom: 10000,
            qtyTo: 9500,
            postedQty: 10000,
        })
        await service.approve('adj1', {} as any, actor)
        expect(returns.createForAdjustment).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({ lines: [{ salesOrderLineId: 'ol1', lineNo: 1, qty: D(500) }] }),
        )
        expect(tx.salesOrderLine.update).not.toHaveBeenCalled()
    })

    it('chỉ đổi giá trên dòng đã xuất: không sinh nghiệp vụ kho', async () => {
        const { service, returns, deliveries } = makeService({
            status: SalesOrderStatus.DELIVERED,
            priceFrom: 20000,
            priceTo: 19800,
            postedQty: 10000,
        })
        await service.approve('adj1', {} as any, actor)
        expect(returns.createForAdjustment).not.toHaveBeenCalled()
        expect(deliveries.createSupplementary).not.toHaveBeenCalled()
    })
})

describe('SalesOrderAdjustmentsService.approve — hàng chưa xuất', () => {
    it('tăng lượng: giữ thêm hàng rồi cập nhật lệnh xuất đang chờ kho', async () => {
        const { service, deliveries } = makeService({ qtyFrom: 10000, qtyTo: 12000 })
        await service.approve('adj1', {} as any, actor)
        expect(deliveries.syncOpenDeliveriesWithOrder).toHaveBeenCalledWith(expect.anything(), 'so1', actor, {
            createIfMissing: true,
        })
    })

    it('tăng lượng mà không đủ tồn trên đơn đã giữ đủ hàng: chặn duyệt', async () => {
        const { service, deliveries } = makeService({ qtyFrom: 10000, qtyTo: 12000, fullyReserved: false })
        await expect(service.approve('adj1', {} as any, actor)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'SALES_ADJUSTMENT_STOCK_INSUFFICIENT' }),
        })
        expect(deliveries.syncOpenDeliveriesWithOrder).not.toHaveBeenCalled()
    })

    it('đơn vốn đang chờ hàng: vẫn cho đổi, đơn tiếp tục chờ', async () => {
        const { service, deliveries } = makeService({
            status: SalesOrderStatus.AWAITING_STOCK,
            qtyFrom: 10000,
            qtyTo: 12000,
            fullyReserved: false,
        })
        await service.approve('adj1', {} as any, actor)
        expect(deliveries.syncOpenDeliveriesWithOrder).toHaveBeenCalledWith(expect.anything(), 'so1', actor, {
            createIfMissing: false,
        })
    })

    it('đơn lô không có lệnh xuất cấp đơn — không đồng bộ lệnh xuất', async () => {
        const { service, deliveries, reservations } = makeService({
            kind: SalesOrderKind.LOT,
            status: SalesOrderStatus.CONFIRMED,
            qtyFrom: 10000,
            qtyTo: 8000,
        })
        await service.approve('adj1', {} as any, actor)
        expect(reservations.trimLotMaster).toHaveBeenCalled()
        expect(deliveries.syncOpenDeliveriesWithOrder).not.toHaveBeenCalled()
    })
})

describe('SalesOrderAdjustmentsService.approve — chỉ đổi giá', () => {
    it('đã có hóa đơn: tự dựng hóa đơn điều chỉnh nháp sau khi duyệt', async () => {
        const { service, tx, invoices, deliveries } = makeService({
            priceFrom: 20000,
            priceTo: 19800,
            issuedInvoice: true,
        })
        await service.approve('adj1', {} as any, actor)
        expect(deliveries.syncOpenDeliveriesWithOrder).not.toHaveBeenCalled()
        expect(invoices.createAdjustmentDrafts).toHaveBeenCalledWith('adj1', actor)
        expect(tx.salesOrderAdjustment.update).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ requiresInvoiceCorrection: true, appliedAt: null }),
            }),
        )
    })

    it('chưa có hóa đơn: áp dụng ngay, không dựng hóa đơn nào', async () => {
        const { service, tx, invoices } = makeService({ priceFrom: 20000, priceTo: 19800 })
        await service.approve('adj1', {} as any, actor)
        expect(invoices.createAdjustmentDrafts).not.toHaveBeenCalled()
        expect(tx.salesOrderAdjustment.update).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ requiresInvoiceCorrection: false, appliedAt: expect.any(Date) }),
            }),
        )
    })

    it('dựng hóa đơn lỗi thì lần duyệt vẫn thành công (kế toán làm tay bằng nút trên phiếu)', async () => {
        const { service, invoices } = makeService({ priceFrom: 20000, priceTo: 19800, issuedInvoice: true })
        invoices.createAdjustmentDrafts.mockRejectedValueOnce(new Error('MISA chưa cấu hình'))
        await expect(service.approve('adj1', {} as any, actor)).resolves.toEqual({ id: 'adj1' })
    })
})

describe('SalesOrderAdjustmentsService.approve — người lập', () => {
    it('người lập không được tự duyệt', async () => {
        const { service } = makeService({ priceFrom: 20000, priceTo: 19800 })
        await expect(service.approve('adj1', {} as any, { userId: 'sale', permissions: [] } as any)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'SALES_APPROVAL_MAKER_CHECKER' }),
        })
    })
})
