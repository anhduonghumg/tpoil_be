import { SalesApprovalStatus, SalesOrderKind, SalesOrderStatus } from '@prisma/client'
import { SalesOrderWorkflowService } from './sales-order-workflow.service'

/**
 * - Thu hồi đơn: yêu cầu xe đang mở phải đóng theo (đơn về nháp thì không còn chuyến nào).
 * - Sửa đơn đang chờ duyệt: yêu cầu duyệt vòng cũ đóng ngay, kể cả khi gửi lại tự động hỏng.
 */

const actor = { userId: 'u1', permissions: [] } as any

function baseWorkflow(tx: any) {
    const workflow = Object.create(SalesOrderWorkflowService.prototype) as any
    workflow.prisma = { $transaction: (fn: any) => fn(tx) }
    workflow.events = { record: jest.fn() }
    workflow.notificationOutbox = { emit: jest.fn(), resolveWorkItems: jest.fn() }
    workflow.orders = { detail: jest.fn().mockResolvedValue({ id: 'so1' }) }
    workflow.logger = { warn: jest.fn() }
    return workflow
}

describe('SalesOrderWorkflowService.recall — yêu cầu xe', () => {
    function make(transportStatus: string | null) {
        const tx: any = {
            salesOrder: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'so1',
                    orderNo: 'BH1',
                    kind: SalesOrderKind.SINGLE,
                    status: SalesOrderStatus.PENDING_REVIEW,
                    approvalCycle: 2,
                    customer: { name: 'Khách A' },
                    approvalRequests: [{ approvalCycle: 2, status: SalesApprovalStatus.PENDING, type: 'STANDARD' }],
                }),
                update: jest.fn(),
            },
            salesApprovalRequest: { updateMany: jest.fn() },
            salesOrderTransportRequest: {
                findUnique: jest.fn().mockResolvedValue(transportStatus ? { id: 'tr1', status: transportStatus } : null),
                update: jest.fn(),
            },
        }
        return { workflow: baseWorkflow(tx), tx }
    }

    it('đóng yêu cầu xe đang mở và báo cho đội xe', async () => {
        const { workflow, tx } = make('ACKNOWLEDGED')
        await workflow.recall('so1', actor)
        expect(tx.salesOrderTransportRequest.update).toHaveBeenCalledWith({
            where: { id: 'tr1' },
            data: { status: 'CANCELLED' },
        })
        expect(workflow.notificationOutbox.emit).toHaveBeenCalledWith(
            expect.objectContaining({ eventType: 'sales.transport.cancelled' }),
            tx,
        )
    })

    it('đội xe chưa nhận chuyến thì chỉ rút việc khỏi hàng chờ, không gửi thông báo hủy', async () => {
        const { workflow, tx } = make('NEW')
        await workflow.recall('so1', actor)
        expect(tx.salesOrderTransportRequest.update).toHaveBeenCalledWith({
            where: { id: 'tr1' },
            data: { status: 'CANCELLED' },
        })
        expect(workflow.notificationOutbox.emit).not.toHaveBeenCalledWith(
            expect.objectContaining({ eventType: 'sales.transport.cancelled' }),
            tx,
        )
        expect(workflow.notificationOutbox.resolveWorkItems).toHaveBeenCalledWith(
            [expect.objectContaining({ sourceType: 'SALES_TRANSPORT_REQUEST', sourceId: 'tr1' })],
            tx,
        )
    })

    it('thu hồi không báo người duyệt mà đóng việc chờ duyệt của vòng hiện tại', async () => {
        const { workflow, tx } = make(null)
        await workflow.recall('so1', actor)
        expect(workflow.notificationOutbox.emit).not.toHaveBeenCalled()
        expect(workflow.notificationOutbox.resolveWorkItems).toHaveBeenCalledWith(
            [
                {
                    sourceType: 'SALES_ORDER_APPROVAL',
                    sourceId: 'so1:STANDARD',
                    actions: ['APPROVE_SALES_ORDER'],
                    sourceVersion: 2,
                },
            ],
            tx,
        )
    })

    it('chuyến đã xong thì giữ nguyên', async () => {
        const { workflow, tx } = make('COMPLETED')
        await workflow.recall('so1', actor)
        expect(tx.salesOrderTransportRequest.update).not.toHaveBeenCalled()
    })
})

describe('SalesOrderWorkflowService.updateDraft — sửa đơn đang chờ duyệt', () => {
    function make(status: SalesOrderStatus) {
        const tx: any = {
            salesOrder: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'so1',
                    kind: SalesOrderKind.SINGLE,
                    status,
                    version: 1,
                    orderDate: new Date(),
                    legalEntityId: 'le',
                    paymentTermType: 'SAME_DAY',
                    paymentTermDays: null,
                    hasTransportFee: false,
                    transportVehiclePlate: null,
                    transportDriverName: null,
                    lines: [],
                }),
                update: jest.fn(),
            },
            salesApprovalRequest: { updateMany: jest.fn() },
        }
        const workflow = baseWorkflow(tx)
        workflow.resolveTransportConfiguration = jest.fn().mockReturnValue({
            hasTransportFee: false,
            vehiclePlate: null,
            driverName: null,
        })
        // Gửi lại tự động hỏng: đơn phải nằm ở nháp mà không còn yêu cầu duyệt cũ nào treo.
        workflow.submit = jest.fn().mockRejectedValue(new Error('validation failed'))
        return { workflow, tx }
    }

    it('đóng yêu cầu duyệt vòng cũ ngay trong lần sửa', async () => {
        const { workflow, tx } = make(SalesOrderStatus.PENDING_REVIEW)
        await workflow.updateDraft('so1', { note: 'sửa' } as any, actor)
        expect(tx.salesApprovalRequest.updateMany).toHaveBeenCalledWith({
            where: { salesOrderId: 'so1', status: SalesApprovalStatus.PENDING },
            data: { status: SalesApprovalStatus.STALE },
        })
        expect(workflow.submit).toHaveBeenCalled()
    })

    it('đơn nháp thì không đụng tới yêu cầu duyệt', async () => {
        const { workflow, tx } = make(SalesOrderStatus.DRAFT)
        await workflow.updateDraft('so1', { note: 'sửa' } as any, actor)
        expect(tx.salesApprovalRequest.updateMany).not.toHaveBeenCalled()
    })
})
