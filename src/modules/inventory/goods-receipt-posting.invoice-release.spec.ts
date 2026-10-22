import { ConflictException } from '@nestjs/common'
import { Prisma, RestrictionEventType } from '@prisma/client'
import { GoodsReceiptPostingService } from './goods-receipt-posting.service'

/**
 * Hàng chờ hóa đơn NCC chỉ được mở bán đúng bằng lượng hóa đơn còn hiệu lực đã phủ. Trước
 * đây một hóa đơn 60 mở cả 100 đã nhận, và hủy hóa đơn khóa lại toàn bộ bất kể các hóa đơn
 * khác còn hiệu lực.
 */

const D = (value: number) => new Prisma.Decimal(value)

type InvoiceEvent = { type: RestrictionEventType; qty: number }

function makeService(options: {
    original: number
    active: number
    originalV15?: number | null
    activeV15?: number | null
    /** Tổng lượng trên các hóa đơn ĐANG còn hiệu lực của dòng nhận. */
    postedInvoiceQty: number
    /** Lịch sử nhả/khóa lại vì hóa đơn của hạn chế này. */
    invoiceEvents?: InvoiceEvent[]
    changeRestriction?: jest.Mock
}) {
    const tx: any = {
        inventoryPendingRelease: {
            findMany: jest.fn().mockResolvedValue([
                {
                    id: 'pending-1',
                    goodsReceiptLineId: 'grl-1',
                    originalActualQty: D(options.original),
                    activeActualQty: D(options.active),
                    originalV15Qty: options.originalV15 == null ? null : D(options.originalV15),
                    activeV15Qty: options.activeV15 == null ? null : D(options.activeV15),
                    events: (options.invoiceEvents ?? []).map((event) => ({
                        type: event.type,
                        actualQty: D(event.qty),
                    })),
                },
            ]),
        },
        supplierInvoiceLine: {
            aggregate: jest.fn().mockResolvedValue({ _sum: { actualQty: D(options.postedInvoiceQty) } }),
        },
    }
    const changeRestriction = options.changeRestriction ?? jest.fn().mockResolvedValue({})
    const service = new GoodsReceiptPostingService({ changeRestriction } as any)
    const args = { goodsReceiptId: 'gr-1', occurredAt: new Date('2026-10-13T00:00:00Z') }
    return {
        tx,
        changeRestriction,
        release: (supplierInvoiceId: string) =>
            service.releasePendingForInvoice(tx, { ...args, supplierInvoiceId }),
        restore: (supplierInvoiceId: string) =>
            service.restorePendingForVoidedInvoice(tx, { ...args, supplierInvoiceId }),
    }
}

const callOf = (mock: jest.Mock) => {
    const call = mock.mock.calls[0][1]
    return {
        type: call.type,
        actualQty: new Prisma.Decimal(call.actualQty).toNumber(),
        v15Qty: call.v15Qty == null ? null : new Prisma.Decimal(call.v15Qty).toNumber(),
        idempotencyKey: call.idempotencyKey,
    }
}

describe('GoodsReceiptPostingService — nhả hàng chờ theo hóa đơn NCC', () => {
    it('nhận 100, hóa đơn 60 thì chỉ mở 60 (V15 theo tỷ lệ)', async () => {
        const { release, changeRestriction, tx } = makeService({
            original: 100,
            active: 100,
            originalV15: 98,
            activeV15: 98,
            postedInvoiceQty: 60,
        })

        await release('inv-1')

        expect(tx.supplierInvoiceLine.aggregate).toHaveBeenCalledWith(
            expect.objectContaining({ where: { receiptLineId: 'grl-1', invoice: { status: 'POSTED' } } }),
        )
        expect(callOf(changeRestriction)).toEqual({
            type: RestrictionEventType.RELEASE,
            actualQty: 60,
            v15Qty: 58.8,
            idempotencyKey: 'goods-receipt:gr-1:invoice-release:pending-1:inv-1',
        })
    })

    it('hóa đơn thứ hai 40 mở nốt phần còn lại, lấy trọn V15 còn lại', async () => {
        const { release, changeRestriction } = makeService({
            original: 100,
            active: 40,
            originalV15: 98,
            activeV15: 39.2,
            postedInvoiceQty: 100,
            invoiceEvents: [{ type: RestrictionEventType.RELEASE, qty: 60 }],
        })

        await release('inv-2')

        expect(callOf(changeRestriction)).toMatchObject({
            actualQty: 40,
            v15Qty: 39.2,
            idempotencyKey: 'goods-receipt:gr-1:invoice-release:pending-1:inv-2',
        })
    })

    it('hàng đã được nhả vì lý do khác (đơn đối ứng) thì hóa đơn không nhả thêm', async () => {
        const { release, changeRestriction } = makeService({
            original: 100,
            active: 0,
            postedInvoiceQty: 100,
        })

        await release('inv-1')
        expect(changeRestriction).not.toHaveBeenCalled()

        // Và hủy hóa đơn cũng không khóa lại phần hóa đơn chưa từng mở.
        const voided = makeService({ original: 100, active: 0, postedInvoiceQty: 0 })
        await voided.restore('inv-1')
        expect(voided.changeRestriction).not.toHaveBeenCalled()
    })

    it('hủy một trong hai hóa đơn chỉ khóa lại phần hóa đơn còn hiệu lực không còn phủ', async () => {
        // Đã mở 100 nhờ hai hóa đơn 60 + 40; hủy hóa đơn 40 → còn hiệu lực 60.
        const { restore, changeRestriction } = makeService({
            original: 100,
            active: 0,
            originalV15: 98,
            activeV15: 0,
            postedInvoiceQty: 60,
            invoiceEvents: [
                { type: RestrictionEventType.RELEASE, qty: 60 },
                { type: RestrictionEventType.RELEASE, qty: 40 },
            ],
        })

        await restore('inv-2')

        expect(callOf(changeRestriction)).toEqual({
            type: RestrictionEventType.ACTIVATE,
            actualQty: 40,
            v15Qty: 39.2,
            idempotencyKey: 'goods-receipt:gr-1:invoice-void:pending-1:inv-2',
        })
    })

    it('hủy rồi phát hành hóa đơn mới vẫn nhả được lần hai', async () => {
        // Lịch sử: nhả 100 (hóa đơn 1), khóa lại 100 (hủy hóa đơn 1). Nay hóa đơn 2 ghi sổ 100.
        const { release, changeRestriction } = makeService({
            original: 100,
            active: 100,
            postedInvoiceQty: 100,
            invoiceEvents: [
                { type: RestrictionEventType.RELEASE, qty: 100 },
                { type: RestrictionEventType.ACTIVATE, qty: 100 },
            ],
        })

        await release('inv-2')

        expect(callOf(changeRestriction)).toMatchObject({
            type: RestrictionEventType.RELEASE,
            actualQty: 100,
            idempotencyKey: 'goods-receipt:gr-1:invoice-release:pending-1:inv-2',
        })
    })

    it('hàng đã giữ/bán rồi thì báo rõ không hủy được hóa đơn', async () => {
        const changeRestriction = jest.fn().mockRejectedValue(
            new ConflictException({ code: 'INVENTORY_AVAILABILITY_INVARIANT_VIOLATION' }),
        )
        const { restore } = makeService({
            original: 100,
            active: 0,
            postedInvoiceQty: 0,
            invoiceEvents: [{ type: RestrictionEventType.RELEASE, qty: 100 }],
            changeRestriction,
        })

        await expect(restore('inv-1')).rejects.toMatchObject({
            response: { code: 'INVOICE_GOODS_ALREADY_COMMITTED' },
        })
    })
})
