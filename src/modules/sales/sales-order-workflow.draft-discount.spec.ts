import { Prisma, SalesOrderKind, SalesOrderStatus } from '@prisma/client'
import { SalesOrderWorkflowService } from './sales-order-workflow.service'

/**
 * Sale hay nhập đơn cho ngày mai rồi hôm sau mới chốt chiết khấu, nên CK phải sửa được
 * ngay trên bảng Nháp mà không dựng lại cả đơn.
 */

const actor = { userId: 'u1', permissions: [] } as any
const D = (value: number | string) => new Prisma.Decimal(value)

function workflowWith(tx: any, extra: Record<string, unknown> = {}) {
    const workflow = Object.create(SalesOrderWorkflowService.prototype) as any
    workflow.prisma = { $transaction: (fn: any) => fn(tx), ...tx }
    workflow.events = { record: jest.fn() }
    workflow.orders = { detail: jest.fn().mockImplementation((id: string) => ({ id })) }
    Object.assign(workflow, extra)
    return workflow
}

function draftLine(extra: Record<string, unknown> = {}) {
    return {
        id: 'l1',
        lineNo: 1,
        unitPrice: D(20000),
        discountBaseAmount: D(0),
        discountAdjustmentAmount: D(0),
        salesOrder: { id: 'o1', orderNo: 'N1', kind: SalesOrderKind.SINGLE, status: SalesOrderStatus.DRAFT },
        ...extra,
    }
}

describe('adjustDraftLineDiscount', () => {
    it('chỉ đổi trường được gửi và tính lại CK cuối', async () => {
        const tx = {
            salesOrderLine: {
                findUnique: jest.fn().mockResolvedValue(draftLine({ discountAdjustmentAmount: D(-50) })),
                update: jest.fn(),
            },
            salesOrder: { update: jest.fn() },
        }
        const workflow = workflowWith(tx)

        await workflow.adjustDraftLineDiscount('l1', { discountBaseAmount: 300 }, actor)

        const data = tx.salesOrderLine.update.mock.calls[0][0].data
        expect(data.discountBaseAmount.toString()).toBe('300')
        expect(data.discountAdjustmentAmount.toString()).toBe('-50')
        expect(data.discountAmount.toString()).toBe('250')
        expect(workflow.events.record).toHaveBeenCalled()
    })

    it('từ chối đơn không còn là nháp', async () => {
        const tx = {
            salesOrderLine: {
                findUnique: jest.fn().mockResolvedValue(
                    draftLine({
                        salesOrder: {
                            id: 'o1',
                            orderNo: 'BH1',
                            kind: SalesOrderKind.SINGLE,
                            status: SalesOrderStatus.PENDING_REVIEW,
                        },
                    }),
                ),
                update: jest.fn(),
            },
            salesOrder: { update: jest.fn() },
        }
        await expect(
            workflowWith(tx).adjustDraftLineDiscount('l1', { discountBaseAmount: 100 }, actor),
        ).rejects.toMatchObject({ response: { code: 'SALES_ORDER_NOT_DRAFT' } })
        expect(tx.salesOrderLine.update).not.toHaveBeenCalled()
    })

    it('từ chối CK cuối âm hoặc vượt đơn giá', async () => {
        const tx = {
            salesOrderLine: { findUnique: jest.fn().mockResolvedValue(draftLine()), update: jest.fn() },
            salesOrder: { update: jest.fn() },
        }
        const workflow = workflowWith(tx)
        await expect(
            workflow.adjustDraftLineDiscount('l1', { discountAdjustmentAmount: -1 }, actor),
        ).rejects.toMatchObject({ response: { code: 'DISCOUNT_INVALID' } })
        await expect(
            workflow.adjustDraftLineDiscount('l1', { discountBaseAmount: 20001 }, actor),
        ).rejects.toMatchObject({ response: { code: 'DISCOUNT_INVALID' } })
    })
})

describe('applyAnnouncedDiscounts', () => {
    const order = (extra: Record<string, unknown> = {}) => ({
        id: 'o1',
        orderNo: 'N1',
        kind: SalesOrderKind.SINGLE,
        status: SalesOrderStatus.DRAFT,
        orderDate: new Date('2026-11-24T00:00:00.000Z'),
        lines: [
            {
                id: 'l1',
                lineNo: 1,
                productId: 'do',
                unitPrice: D(20000),
                receivingWarehouseId: 'k1',
                issueWarehouseId: null,
                receivingWarehouseAreaId: null,
                discountBaseAmount: D(0),
                discountAdjustmentAmount: D(-20),
            },
            {
                id: 'l2',
                lineNo: 2,
                productId: 'ron95',
                unitPrice: D(22000),
                receivingWarehouseId: 'k1',
                issueWarehouseId: null,
                receivingWarehouseAreaId: null,
                discountBaseAmount: D(0),
                discountAdjustmentAmount: D(0),
            },
        ],
        ...extra,
    })

    function setup(
        orders: any[],
        announced: Map<string, Prisma.Decimal>,
        currentStatus: SalesOrderStatus = SalesOrderStatus.DRAFT,
    ) {
        const tx = {
            salesOrder: {
                findMany: jest.fn().mockResolvedValue(orders),
                findUnique: jest.fn().mockResolvedValue({ status: currentStatus }),
                update: jest.fn(),
            },
            salesOrderLine: { update: jest.fn() },
            warehouse: { findMany: jest.fn().mockResolvedValue([]) },
        }
        const discounts = { resolveDiscounts: jest.fn().mockResolvedValue(announced) }
        return { tx, discounts, workflow: workflowWith(tx, { discounts }) }
    }

    it('áp CK gốc, giữ CK điều chỉnh, báo dòng bảng chưa có', async () => {
        const { tx, workflow } = setup([order()], new Map([['k1:do', D(300)]]))

        const result = await workflow.applyAnnouncedDiscounts(['o1'], actor)

        expect(tx.salesOrderLine.update).toHaveBeenCalledTimes(1)
        const data = tx.salesOrderLine.update.mock.calls[0][0].data
        expect(data.discountBaseAmount.toString()).toBe('300')
        expect(data.discountAmount.toString()).toBe('280')
        expect(result).toMatchObject({ updatedOrders: 1, updatedLines: 1, skippedOrders: [] })
        expect(result.problems).toEqual([
            expect.objectContaining({ orderNo: 'N1', lineNo: 2 }),
        ])
    })

    it('tra bảng ở đầu ngày đơn (giờ VN) khi ngày đơn đã qua', async () => {
        const { discounts, workflow } = setup(
            [order({ orderDate: new Date('2026-01-05T00:00:00.000Z') })],
            new Map(),
        )
        await workflow.applyAnnouncedDiscounts(['o1'], actor)
        expect(discounts.resolveDiscounts.mock.calls[0][1].toISOString()).toBe('2026-01-04T17:00:00.000Z')
    })

    it('bỏ qua đơn không còn là nháp, kể cả khi vừa bị gửi duyệt giữa chừng', async () => {
        const notDraft = setup([order({ status: SalesOrderStatus.PENDING_REVIEW })], new Map([['k1:do', D(300)]]))
        const first = await notDraft.workflow.applyAnnouncedDiscounts(['o1'], actor)
        expect(first).toMatchObject({ updatedOrders: 0, skippedOrders: ['N1'] })
        expect(notDraft.tx.salesOrderLine.update).not.toHaveBeenCalled()

        const raced = setup([order()], new Map([['k1:do', D(300)]]), SalesOrderStatus.PENDING_REVIEW)
        const second = await raced.workflow.applyAnnouncedDiscounts(['o1'], actor)
        expect(second).toMatchObject({ updatedOrders: 0, skippedOrders: ['N1'] })
        expect(raced.tx.salesOrderLine.update).not.toHaveBeenCalled()
    })
})
