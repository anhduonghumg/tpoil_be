import { Prisma, SalesOrderKind } from '@prisma/client'
import { SalesOrderWorkflowService } from './sales-order-workflow.service'

/** Đơn lô có lịch thanh toán riêng được duyệt thì kế toán công nợ phải được báo lịch. */

const D = (value: number | string) => new Prisma.Decimal(value)

function make(kind: SalesOrderKind, paymentPlans: any[]) {
    const tx: any = {
        salesOrder: {
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                kind,
                orderNo: 'BH1',
                version: 1,
                approvalCycle: 2,
                customer: { name: 'Khách A' },
                lines: [{ orderedActualQty: D(1000), unitPrice: D(20000), discountAmount: D(500), taxRate: null, vatRate: null, lotPosition: null }],
                paymentPlans,
            }),
        },
        invoiceProviderConfig: { findFirst: jest.fn().mockResolvedValue({ defaultVatRate: { rate: D(10), isExempt: false } }) },
        salesOrderLine: { findMany: jest.fn().mockResolvedValue([{ productId: 'p1' }]) },
    }
    const workflow = Object.create(SalesOrderWorkflowService.prototype) as any
    workflow.holdReallocations = {
        executePlans: jest.fn().mockResolvedValue({ donorOrderIds: [] }),
        backfillOpen: jest.fn(),
    }
    workflow.checks = { run: jest.fn().mockResolvedValue({ warnings: [] }) }
    workflow.quotas = { assertWithinQuota: jest.fn() }
    workflow.reservations = { reserveOrder: jest.fn().mockResolvedValue({ fullyReserved: true, lines: [] }) }
    workflow.lots = { openPositions: jest.fn() }
    workflow.deliveries = { createForOrder: jest.fn() }
    workflow.orderStatus = { recompute: jest.fn() }
    workflow.notificationOutbox = { emit: jest.fn() }
    return { workflow, tx }
}

const plans = [
    { dueDate: new Date('2026-11-30T00:00:00Z'), percent: D(60), amount: null },
    { dueDate: new Date('2026-12-05T00:00:00Z'), percent: D(40), amount: null },
]
const actor = { userId: 'u1', permissions: [] } as any

describe('SalesOrderWorkflowService.onApproved — báo lịch thanh toán đơn lô', () => {
    it('đơn lô có lịch: báo kế toán công nợ ngày và số tiền từng đợt', async () => {
        const { workflow, tx } = make(SalesOrderKind.LOT, plans)
        await workflow.onApproved(tx, 'so1', actor)
        expect(workflow.notificationOutbox.emit).toHaveBeenCalledTimes(1)
        const [event, usedTx] = workflow.notificationOutbox.emit.mock.calls[0]
        expect(usedTx).toBe(tx)
        expect(event).toMatchObject({
            eventType: 'sales.receivable.lot_payment_plan',
            dedupeKey: 'sales.receivable.lot_payment_plan:so1:cycle2',
            payload: {
                entityType: 'SALES_ORDER',
                entityId: 'so1',
                recipientPermissionCodes: ['sales.credit.manage'],
                excludeUserIds: ['u1'],
                totalAmount: '21.450.000 đ',
                planSummary: 'Đợt 1: 30/11/2026 60% (12.870.000 đ); Đợt 2: 05/12/2026 40% (8.580.000 đ)',
            },
        })
        expect(event.payload.actionRequired).toBeUndefined()
    })

    it('đợt khai bằng số tiền: quy về tổng thanh toán gồm VAT như hóa đơn', async () => {
        const { workflow, tx } = make(SalesOrderKind.LOT, [{ ...plans[0], percent: null, amount: D(19500000) }])
        await workflow.onApproved(tx, 'so1', actor)
        expect(workflow.notificationOutbox.emit.mock.calls[0][0].payload.planSummary).toBe(
            'Đợt 1: 30/11/2026 (21.450.000 đ)',
        )
    })

    it('đơn lô không có lịch: không báo', async () => {
        const { workflow, tx } = make(SalesOrderKind.LOT, [])
        await workflow.onApproved(tx, 'so1', actor)
        expect(workflow.notificationOutbox.emit).not.toHaveBeenCalled()
    })

    it('đơn lấy 1 lần: không báo dù có lịch', async () => {
        const { workflow, tx } = make(SalesOrderKind.SINGLE, plans)
        await workflow.onApproved(tx, 'so1', actor)
        expect(workflow.notificationOutbox.emit).not.toHaveBeenCalled()
    })
})
