import { SalesInvoiceStatus, SalesOrderKind, SalesOrderStatus } from '@prisma/client'
import { SalesOrderWorkflowService } from './sales-order-workflow.service'

/**
 * "Trả về chờ duyệt" chỉ hợp lệ khi đơn chưa phát sinh chứng từ không rút lại được. Hóa đơn
 * đã ra (kể cả đang gửi MISA hoặc gửi lỗi) phải chặn; hóa đơn nháp thì không chặn.
 */

function makeWorkflow(options: {
    kind?: SalesOrderKind
    status?: SalesOrderStatus
    invoiceStatus?: SalesInvoiceStatus | null
}) {
    const tx: any = {
        salesOrder: {
            findUnique: jest.fn().mockResolvedValue({
                orderNo: 'BH1',
                kind: options.kind ?? SalesOrderKind.SINGLE,
                status: options.status ?? SalesOrderStatus.RESERVED,
                purchaseOrders: [],
            }),
        },
        salesInvoice: {
            // Mô phỏng đúng bộ lọc của hàm: chỉ trả về hóa đơn không phải nháp/đã hủy.
            findFirst: jest.fn().mockImplementation(({ where }) => {
                const status = options.invoiceStatus
                if (!status || where.status.notIn.includes(status)) return Promise.resolve(null)
                return Promise.resolve({ invoiceNoInternal: 'HD1', misaInvoiceNo: '0001', status })
            }),
        },
        salesOrderAdjustment: { findFirst: jest.fn().mockResolvedValue(null) },
        salesLotWithdrawalRequest: { count: jest.fn().mockResolvedValue(0) },
        salesLotPosition: { count: jest.fn().mockResolvedValue(0) },
    }
    const workflow = Object.create(SalesOrderWorkflowService.prototype) as SalesOrderWorkflowService
    ;(workflow as any).deliveries = { hasPostedDelivery: jest.fn().mockResolvedValue(false) }
    return { workflow, tx }
}

describe('SalesOrderWorkflowService.findReturnToReviewBlock — hóa đơn', () => {
    it.each([SalesInvoiceStatus.ISSUED, SalesInvoiceStatus.PENDING_ISSUE, SalesInvoiceStatus.ISSUE_FAILED])(
        'chặn khi đơn có hóa đơn %s',
        async (invoiceStatus) => {
            const { workflow, tx } = makeWorkflow({ invoiceStatus })
            const block = await workflow.findReturnToReviewBlock(tx, 'so1')
            expect(block?.code).toBe('SALES_ORDER_HAS_EFFECTIVE_INVOICE')
        },
    )

    it('chặn đơn lô đã xuất hóa đơn cả lô ngay khi xác nhận', async () => {
        const { workflow, tx } = makeWorkflow({
            kind: SalesOrderKind.LOT,
            status: SalesOrderStatus.CONFIRMED,
            invoiceStatus: SalesInvoiceStatus.ISSUED,
        })
        expect((await workflow.findReturnToReviewBlock(tx, 'so1'))?.code).toBe('SALES_ORDER_HAS_EFFECTIVE_INVOICE')
    })

    it('không chặn khi chỉ có hóa đơn nháp', async () => {
        const { workflow, tx } = makeWorkflow({ invoiceStatus: SalesInvoiceStatus.DRAFT })
        expect(await workflow.findReturnToReviewBlock(tx, 'so1')).toBeNull()
    })

    it('không chặn khi chưa có hóa đơn nào', async () => {
        const { workflow, tx } = makeWorkflow({ invoiceStatus: null })
        expect(await workflow.findReturnToReviewBlock(tx, 'so1')).toBeNull()
    })
})
