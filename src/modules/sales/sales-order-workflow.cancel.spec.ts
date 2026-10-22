import { SalesApprovalStatus, SalesOrderKind, SalesOrderStatus } from '@prisma/client'
import { SalesOrderWorkflowService } from './sales-order-workflow.service'

/** Hủy đơn phải kéo theo những gì còn treo trên đơn: phiếu rút (đơn lô) và điều chỉnh chờ duyệt. */

function makeWorkflow(kind: SalesOrderKind) {
    const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        salesOrder: {
            findUnique: jest.fn().mockResolvedValue({
                id: 'so1',
                orderNo: 'BH1',
                kind,
                status: SalesOrderStatus.CONFIRMED,
                version: 3,
                approvalCycle: 1,
                createdById: 'sale',
                customer: { name: 'Khách A' },
                approvalRequests: [],
                purchaseOrders: [],
            }),
            update: jest.fn().mockResolvedValue({}),
        },
        salesInvoice: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
        salesApprovalRequest: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        salesOrderAdjustment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        salesLotAdjustment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        salesOrderTransportRequest: { findUnique: jest.fn().mockResolvedValue(null) },
    }
    const workflow = Object.create(SalesOrderWorkflowService.prototype) as any
    workflow.prisma = { $transaction: (fn: any) => fn(tx) }
    workflow.deliveries = {
        hasPostedDelivery: jest.fn().mockResolvedValue(false),
        voidOpenDeliveries: jest.fn(),
    }
    workflow.reservations = { releaseOrder: jest.fn() }
    workflow.holdReallocations = { afterRecipientReleased: jest.fn() }
    workflow.withdrawals = { cancelForLotOrder: jest.fn().mockResolvedValue(2) }
    workflow.events = { record: jest.fn() }
    workflow.notificationOutbox = { emit: jest.fn() }
    workflow.orders = { detail: jest.fn().mockResolvedValue({ id: 'so1' }) }
    return { workflow: workflow as SalesOrderWorkflowService & any, tx }
}

const actor = { userId: 'u1', permissions: [] } as any

describe('SalesOrderWorkflowService.cancel — dọn những gì còn treo', () => {
    it('đơn lô: hủy theo các phiếu rút còn dở', async () => {
        const { workflow, tx } = makeWorkflow(SalesOrderKind.LOT)
        await workflow.cancel('so1', 'Khách hủy lô', actor)
        expect(workflow.withdrawals.cancelForLotOrder).toHaveBeenCalledWith(tx, 'so1', actor, 'Khách hủy lô')
    })

    it('đơn lấy 1 lần: không đụng tới phiếu rút', async () => {
        const { workflow } = makeWorkflow(SalesOrderKind.SINGLE)
        await workflow.cancel('so1', 'Khách hủy', actor)
        expect(workflow.withdrawals.cancelForLotOrder).not.toHaveBeenCalled()
    })

    it('đóng phiếu điều chỉnh (DCBH) và điều chỉnh giảm lô đang chờ duyệt', async () => {
        const { workflow, tx } = makeWorkflow(SalesOrderKind.LOT)
        await workflow.cancel('so1', 'Khách hủy lô', actor)
        expect(tx.salesOrderAdjustment.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { salesOrderId: 'so1', status: SalesApprovalStatus.PENDING },
                data: expect.objectContaining({ status: SalesApprovalStatus.CANCELLED }),
            }),
        )
        expect(tx.salesLotAdjustment.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { position: { orderLine: { salesOrderId: 'so1' } }, status: SalesApprovalStatus.PENDING },
                data: expect.objectContaining({ status: SalesApprovalStatus.CANCELLED }),
            }),
        )
    })
})
