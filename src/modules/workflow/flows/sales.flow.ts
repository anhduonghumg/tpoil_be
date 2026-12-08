import { Prisma } from '@prisma/client'
import type { WorkflowCaseFacts, WorkflowFlowDef, WorkflowStepDef, WorkflowStepFact } from '../workflow.types'

export const SALES_ORDER_FLOW_CODE = 'SALES_ORDER'
export const SALES_WITHDRAWAL_FLOW_CODE = 'SALES_WITHDRAWAL'

/** Nhắc thu tiền từ chừng này ngày trước hạn; trước đó khoản phải thu chưa thành việc. */
export const COLLECT_REMIND_DAYS = 3

/**
 * Các bước sau khi duyệt, chung cho đơn lẻ và yêu cầu rút lô:
 * - Hàng (GOODS): kho xuất → Sale xử lý lệnh kho trả lại / chênh lệch số lượng
 * - Đơn (DOC): kế toán xuất hóa đơn (sau khi xuất kho và hết chênh lệch)
 * - Tiền (MONEY): Sale thu tiền theo hạn của khoản phải thu
 */
const fulfilmentSteps = (noun: string, casePath: string): WorkflowStepDef[] => [
    { key: 'fixReturned', track: 'GOODS', department: 'SALES', title: `Xử lý lệnh xuất kho bị trả lại (${noun})`, label: 'Kho trả lại', requires: ['approve'], expectedHours: 4, action: { label: 'Xem lệnh trả lại', path: '/sales/deliveries?tab=RETURNS' } },
    { key: 'issue', track: 'GOODS', department: 'WAREHOUSE', title: `Xuất kho ${noun}`, label: 'Xuất kho', requires: ['approve', 'fixReturned'], expectedHours: 8, action: { label: 'Xác nhận xuất', path: '/sales/deliveries' } },
    { key: 'reconcile', track: 'GOODS', department: 'SALES', title: `Xử lý chênh lệch xuất kho (${noun})`, label: 'Chênh lệch', requires: ['approve'], expectedHours: 8, action: { label: 'Xử lý chênh lệch', path: casePath } },
    { key: 'invoice', track: 'DOC', department: 'ACCOUNTING', title: `Xuất hóa đơn ${noun}`, label: 'Hóa đơn', requires: ['approve', 'issue', 'reconcile'], expectedHours: 24, action: { label: 'Xuất hóa đơn', path: '/sales/invoices' } },
    { key: 'collect', track: 'MONEY', department: 'SALES', title: `Thu tiền khách (${noun})`, label: 'Thu tiền', requires: ['invoice'], expectedHours: 24, action: { label: 'Xem công nợ', path: '/sales/receivables' } },
]

/**
 * Luồng đơn bán (đơn lẻ và đơn lô). Đơn lô chỉ có duyệt, hóa đơn cả lô (nếu xuất khi xác nhận)
 * và thu tiền; hàng đi theo từng yêu cầu rút (luồng SALES_WITHDRAWAL).
 */
export const SALES_ORDER_FLOW: WorkflowFlowDef = {
    code: SALES_ORDER_FLOW_CODE,
    label: 'Đơn bán',
    steps: [
        { key: 'resubmit', track: 'DOC', department: 'SALES', title: 'Sửa và gửi lại đơn bán', label: 'Gửi lại', requires: [], expectedHours: 8, action: { label: 'Mở đơn', path: '/sales/orders/:caseId' } },
        { key: 'approve', track: 'DOC', department: 'SALES', title: 'Duyệt đơn bán', label: 'Duyệt đơn', requires: ['resubmit'], expectedHours: 4, action: { label: 'Duyệt đơn', path: '/sales/approvals' } },
        { key: 'stock', track: 'GOODS', department: 'SALES', title: 'Giữ đủ hàng cho đơn bán', label: 'Giữ hàng', requires: ['approve'], expectedHours: 8, action: { label: 'Mở đơn', path: '/sales/orders/:caseId' } },
        ...fulfilmentSteps('đơn bán', '/sales/orders/:caseId'),
    ],
}

/** Luồng yêu cầu rút hàng từ đơn lô. */
export const SALES_WITHDRAWAL_FLOW: WorkflowFlowDef = {
    code: SALES_WITHDRAWAL_FLOW_CODE,
    label: 'Rút lô',
    steps: [
        { key: 'resubmit', track: 'DOC', department: 'SALES', title: 'Sửa và gửi lại yêu cầu rút lô', label: 'Gửi lại', requires: [], expectedHours: 8, action: { label: 'Mở yêu cầu', path: '/sales/withdrawals' } },
        { key: 'source', track: 'DOC', department: 'SALES', title: 'Chọn đơn lô nguồn cho yêu cầu rút', label: 'Chọn lô', requires: ['resubmit'], expectedHours: 8, action: { label: 'Chọn đơn lô', path: '/sales/withdrawals' } },
        { key: 'approve', track: 'DOC', department: 'SALES', title: 'Duyệt yêu cầu rút lô', label: 'Duyệt rút', requires: ['source'], expectedHours: 4, action: { label: 'Duyệt', path: '/sales/approvals' } },
        ...fulfilmentSteps('rút lô', '/sales/withdrawals'),
    ],
}

const DELIVERY_WHERE = { status: { not: 'VOIDED' } } satisfies Prisma.SalesDeliveryWhereInput
const DELIVERY_SELECT = { status: true, createdAt: true, confirmedAt: true, returnedAt: true, returnedReason: true, updatedAt: true } satisfies Prisma.SalesDeliverySelect

const RECEIVABLE_WHERE = { status: { not: 'VOIDED' } } satisfies Prisma.ReceivableOpenItemWhereInput
const RECEIVABLE_SELECT = { id: true, status: true, outstandingAmount: true, dueDate: true, updatedAt: true } satisfies Prisma.ReceivableOpenItemSelect

/** Hóa đơn gốc / thay thế (hóa đơn điều chỉnh không tính). */
const INVOICE_WHERE = { documentType: { in: ['ORIGINAL', 'REPLACEMENT'] }, status: { not: 'CANCELLED' } } satisfies Prisma.SalesInvoiceWhereInput
const INVOICE_SELECT = {
    status: true,
    issuedAt: true,
    createdAt: true,
    receivableItems: { where: RECEIVABLE_WHERE, select: RECEIVABLE_SELECT },
} satisfies Prisma.SalesInvoiceSelect

const RECONCILIATION_ARGS = {
    select: {
        lines: {
            where: { supersededById: null, delivery: { status: { not: 'VOIDED' } } },
            select: { status: true, resolvedAt: true, updatedAt: true },
        },
    },
} satisfies Prisma.SalesReconciliationDefaultArgs

/** Dữ liệu cần đọc của một đơn bán để tính việc. */
export const SALES_ORDER_CASE_INCLUDE = {
    customer: { select: { code: true, name: true } },
    lines: { select: { orderedActualQty: true, product: { select: { code: true, name: true } } }, orderBy: { lineNo: 'asc' } },
    // Lệnh xuất / hóa đơn / công nợ của các lần rút thuộc hồ sơ rút lô, không tính vào hồ sơ đơn lô.
    deliveries: { where: { ...DELIVERY_WHERE, withdrawalRequestId: null }, select: DELIVERY_SELECT },
    reconciliation: RECONCILIATION_ARGS,
    invoices: { where: { ...INVOICE_WHERE, withdrawalRequestId: null }, select: INVOICE_SELECT },
    receivableItems: { where: { ...RECEIVABLE_WHERE, withdrawalRequestId: null }, select: RECEIVABLE_SELECT },
} satisfies Prisma.SalesOrderInclude

export type SalesOrderCaseRecord = Prisma.SalesOrderGetPayload<{ include: typeof SALES_ORDER_CASE_INCLUDE }>

/** Dữ liệu cần đọc của một yêu cầu rút lô để tính việc. */
export const SALES_WITHDRAWAL_CASE_INCLUDE = {
    customer: { select: { code: true, name: true } },
    salesOrder: { select: { orderNo: true, lotInvoiceMode: true } },
    lines: { select: { requestedQty: true, product: { select: { code: true, name: true } } } },
    deliveries: { where: DELIVERY_WHERE, select: DELIVERY_SELECT },
    reconciliation: RECONCILIATION_ARGS,
    invoices: { where: INVOICE_WHERE, select: INVOICE_SELECT },
    receivableItems: { where: RECEIVABLE_WHERE, select: RECEIVABLE_SELECT },
} satisfies Prisma.SalesLotWithdrawalRequestInclude

export type SalesWithdrawalCaseRecord = Prisma.SalesLotWithdrawalRequestGetPayload<{ include: typeof SALES_WITHDRAWAL_CASE_INCLUDE }>

type Delivery = SalesOrderCaseRecord['deliveries'][number]
type Invoice = SalesOrderCaseRecord['invoices'][number]
type Receivable = SalesOrderCaseRecord['receivableItems'][number]
type ReconLine = NonNullable<SalesOrderCaseRecord['reconciliation']>['lines'][number]

const DAY = 24 * 3_600_000
const n = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? 0 : Number(v))
const latest = (dates: (Date | null | undefined)[]) => dates.filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null
const earliest = (dates: (Date | null | undefined)[]) => dates.filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null
const qty = (v: number) => Math.round(v).toLocaleString('vi-VN')
const money = (v: number) => `${Math.round(v).toLocaleString('vi-VN')} đ`

/**
 * Bước "ngoại lệ" (bị trả về, thiếu hàng, kho trả lại, chênh lệch) chỉ thành việc khi tình huống
 * xảy ra; đã từng có việc thì giữ bước áp dụng để việc được đóng là "xong" thay vì "hủy".
 */
const exceptionStep = (known: Set<string>, key: string, active: boolean, doneAt: Date | null, note: string | null = null): WorkflowStepFact => ({
    applicable: active || known.has(key),
    done: !active,
    doneAt: active ? null : doneAt,
    note: active ? note : null,
})

/** Kho, chênh lệch, hóa đơn, thu tiền — chung cho đơn lẻ và yêu cầu rút lô. */
function fulfilmentFacts(
    src: { deliveries: Delivery[]; reconciliation: { lines: ReconLine[] } | null; invoices: Invoice[]; receivables: Receivable[]; invoiceApplicable: boolean },
    known: Set<string>,
    now: Date,
): { steps: Record<string, WorkflowStepFact>; settled: boolean } {
    const pending = src.deliveries.filter((d) => d.status === 'DRAFT' || d.status === 'READY')
    const returned = src.deliveries.filter((d) => d.status === 'RETURNED')
    const posted = src.deliveries.filter((d) => d.status === 'POSTED')
    const variances = (src.reconciliation?.lines ?? []).filter((l) => l.status === 'VARIANCE')
    const issued = src.invoices.filter((i) => i.status === 'ISSUED' || i.status === 'REPLACED')
    const unissued = src.invoices.filter((i) => i.status === 'DRAFT' || i.status === 'PENDING_ISSUE' || i.status === 'ISSUE_FAILED')

    // Khoản phải thu của hóa đơn và của chính chứng từ (đơn trả trước, không qua hóa đơn).
    const receivables = [...new Map([...src.receivables, ...src.invoices.flatMap((i) => i.receivableItems)].map((r) => [r.id, r])).values()]
    const open = receivables.filter((r) => r.status === 'OPEN' || r.status === 'PARTIALLY_SETTLED')
    const outstanding = open.reduce((sum, r) => sum + n(r.outstandingAmount), 0)
    const firstDue = earliest(open.map((r) => r.dueDate))
    // Trả chậm: khoản phải thu chỉ thành việc từ vài ngày trước hạn sớm nhất (như mốc gia hạn hợp đồng).
    const remindAt = firstDue ? new Date(firstDue.getTime() - COLLECT_REMIND_DAYS * DAY) : null
    const collectDue = !open.length || !remindAt || now >= remindAt

    const steps: Record<string, WorkflowStepFact> = {
        fixReturned: exceptionStep(
            known,
            'fixReturned',
            returned.length > 0,
            latest(src.deliveries.map((d) => d.updatedAt)),
            returned.map((d) => d.returnedReason).filter(Boolean).join('; ') || `${returned.length} lệnh kho trả lại`,
        ),
        issue: {
            applicable: src.deliveries.length > 0,
            done: src.deliveries.length > 0 && pending.length === 0 && returned.length === 0,
            doneAt: latest(posted.map((d) => d.confirmedAt ?? d.updatedAt)),
            note: pending.length && posted.length ? `Đã xuất ${posted.length}/${src.deliveries.length} lệnh` : null,
        },
        reconcile: exceptionStep(
            known,
            'reconcile',
            variances.length > 0,
            latest((src.reconciliation?.lines ?? []).map((l) => l.resolvedAt ?? l.updatedAt)),
            `${variances.length} dòng lệch số lượng so với đơn`,
        ),
        invoice: {
            applicable: src.invoiceApplicable,
            done: issued.length > 0,
            doneAt: latest(issued.map((i) => i.issuedAt ?? i.createdAt)),
            note: unissued.some((i) => i.status === 'ISSUE_FAILED')
                ? 'Phát hành hóa đơn lỗi, cần phát hành lại'
                : unissued.length
                  ? 'Đã có hóa đơn nháp, chờ phát hành'
                  : null,
        },
        collect: {
            applicable: receivables.length > 0 && (collectDue || known.has('collect')),
            done: receivables.length > 0 && open.length === 0,
            doneAt: latest(receivables.map((r) => r.updatedAt)),
            note: open.length ? `Còn phải thu ${money(outstanding)}` : null,
            availableAt: remindAt,
            // Hạn của việc là hết ngày đến hạn thanh toán sớm nhất.
            dueAt: firstDue ? new Date(firstDue.getTime() + DAY - 1) : null,
        },
    }
    // Hồ sơ chỉ xong khi đã thu đủ, kể cả lúc khoản phải thu chưa tới mốc nhắc.
    return { steps, settled: open.length === 0 }
}

const allDone = (steps: Record<string, WorkflowStepFact>) => Object.values(steps).every((s) => !s.applicable || s.done)

const productList = (lines: { product: { code: string | null; name: string } | null }[]) =>
    [...new Set(lines.map((l) => l.product?.code ?? l.product?.name).filter(Boolean))].join(', ')

const APPROVED_ORDER = ['CONFIRMED', 'AWAITING_STOCK', 'PARTIALLY_RESERVED', 'RESERVED', 'WAREHOUSE_PROCESSING', 'PARTIALLY_DELIVERED', 'DELIVERED', 'AWAITING_RECONCILIATION', 'AWAITING_INVOICE', 'COMPLETED']

/** Đơn đã từng gửi duyệt mới có hồ sơ; nháp chưa gửi là việc riêng của người lập. */
export const salesOrderHasCase = (order: { status: string; approvalCycle: number; submittedAt: Date | null }) =>
    order.status !== 'DRAFT' || order.approvalCycle > 0 || !!order.submittedAt

/** Đọc chứng từ thật của đơn bán ra trạng thái từng bước. */
export function salesOrderCaseFacts(order: SalesOrderCaseRecord, known: Set<string> = new Set(), now = new Date()): WorkflowCaseFacts {
    const approved = APPROVED_ORDER.includes(order.status)
    const sentBack = order.status === 'REJECTED' || order.status === 'DRAFT'
    const isLot = order.kind === 'LOT'
    const shortage = !isLot && (order.status === 'AWAITING_STOCK' || order.status === 'PARTIALLY_RESERVED')

    const approveNote = [
        order.oversellStatus === 'REQUESTED' ? 'Sale xin bán vượt tồn' : null,
        order.quotaOverrideStatus === 'REQUESTED' ? 'Sale xin vượt hạn mức' : null,
    ]
        .filter(Boolean)
        .join(' · ')

    const fulfilment = fulfilmentFacts(
        {
            deliveries: order.deliveries,
            reconciliation: order.reconciliation,
            invoices: order.invoices,
            receivables: order.receivableItems,
            // Đơn lô: hóa đơn cả lô chỉ khi xuất lúc xác nhận; xuất theo tiến độ rút thì nằm ở yêu cầu rút.
            invoiceApplicable: !isLot || order.lotInvoiceMode === 'ON_CONFIRMATION',
        },
        known,
        now,
    )
    const steps: Record<string, WorkflowStepFact> = {
        resubmit: exceptionStep(known, 'resubmit', sentBack, order.submittedAt, order.status === 'REJECTED' ? `Bị từ chối${order.rejectedReason ? `: ${order.rejectedReason}` : ''}` : 'Đơn đã rút về nháp'),
        approve: { applicable: true, done: approved, doneAt: order.approvedAt ?? order.submittedAt, note: approveNote || null },
        stock: exceptionStep(known, 'stock', shortage, order.updatedAt, order.status === 'PARTIALLY_RESERVED' ? 'Mới giữ được một phần hàng' : 'Chưa giữ được hàng'),
        ...fulfilment.steps,
    }
    if (isLot) {
        // Hàng của đơn lô đi theo yêu cầu rút: không có việc kho / chênh lệch ở hồ sơ đơn lô.
        for (const key of ['stock', 'fixReturned', 'issue', 'reconcile']) steps[key] = { applicable: false, done: false }
    }

    const orderedQty = order.lines.reduce((sum, l) => sum + n(l.orderedActualQty), 0)
    const customer = order.customer?.code ?? order.customer?.name ?? ''
    const cancelled = order.status === 'CANCELLED'
    const completed = !cancelled && approved && allDone(steps) && fulfilment.settled
    return {
        caseId: order.id,
        caseCode: order.orderNo,
        title: `${order.orderNo} · ${customer}`.trim(),
        detail: [isLot ? 'Đơn lô' : '', productList(order.lines), orderedQty ? `${qty(orderedQty)} lít` : ''].filter(Boolean).join(' · '),
        openedAt: order.submittedAt ?? order.createdAt,
        cancelled,
        completed,
        completedAt: completed ? latest(Object.values(steps).map((s) => (s.applicable ? s.doneAt : null))) : null,
        steps,
    }
}

const APPROVED_WITHDRAWAL = ['APPROVED', 'RESERVED', 'WAREHOUSE_PROCESSING', 'ISSUED']

export const salesWithdrawalHasCase = (w: { status: string; approvalCycle: number; submittedAt: Date | null }) =>
    w.status !== 'DRAFT' || w.approvalCycle > 0 || !!w.submittedAt

/** Đọc chứng từ thật của yêu cầu rút lô ra trạng thái từng bước. */
export function salesWithdrawalCaseFacts(w: SalesWithdrawalCaseRecord, known: Set<string> = new Set(), now = new Date()): WorkflowCaseFacts {
    const approved = APPROVED_WITHDRAWAL.includes(w.status)
    const sentBack = w.status === 'REJECTED' || w.status === 'DRAFT'
    const fulfilment = fulfilmentFacts(
        {
            deliveries: w.deliveries,
            reconciliation: w.reconciliation,
            invoices: w.invoices,
            receivables: w.receivableItems,
            invoiceApplicable: w.salesOrder?.lotInvoiceMode === 'ON_WITHDRAWAL',
        },
        known,
        now,
    )
    const steps: Record<string, WorkflowStepFact> = {
        resubmit: exceptionStep(known, 'resubmit', sentBack, w.submittedAt, w.status === 'REJECTED' ? `Bị từ chối${w.rejectedReason ? `: ${w.rejectedReason}` : ''}` : 'Yêu cầu đã rút về nháp'),
        source: exceptionStep(known, 'source', w.status === 'NEED_SOURCE', w.submittedAt, 'Chưa tìm được đơn lô khớp'),
        approve: { applicable: true, done: approved, doneAt: w.approvedAt ?? w.submittedAt },
        ...fulfilment.steps,
    }

    const requestedQty = w.lines.reduce((sum, l) => sum + n(l.requestedQty), 0)
    const customer = w.customer?.code ?? w.customer?.name ?? ''
    const cancelled = w.status === 'CANCELLED'
    const completed = !cancelled && approved && allDone(steps) && fulfilment.settled
    return {
        caseId: w.id,
        caseCode: w.requestNo,
        title: `${w.requestNo} · ${customer}`.trim(),
        detail: [w.salesOrder?.orderNo ? `Lô ${w.salesOrder.orderNo}` : '', productList(w.lines), requestedQty ? `${qty(requestedQty)} lít` : ''].filter(Boolean).join(' · '),
        openedAt: w.submittedAt ?? w.createdAt,
        cancelled,
        completed,
        completedAt: completed ? latest(Object.values(steps).map((s) => (s.applicable ? s.doneAt : null))) : null,
        steps,
    }
}
