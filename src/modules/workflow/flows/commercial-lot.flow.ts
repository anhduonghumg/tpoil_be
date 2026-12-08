import { Prisma } from '@prisma/client'
import { orderPayableAmount } from 'src/modules/purchases/commercial-payments/order-prepayments'
import type { WorkflowCaseFacts, WorkflowFlowDef, WorkflowStepFact } from '../workflow.types'

export const COMMERCIAL_LOT_FLOW_CODE = 'COMMERCIAL_LOT'

/**
 * Luồng mua thương mại lô: hóa đơn, thanh toán và hàng theo dõi riêng sau duyệt.
 * - Đơn (DOC): duyệt đơn → nhận hóa đơn NCC (hóa đơn về lúc nào cũng được, không chờ thanh toán)
 * - Tiền (MONEY): đề nghị thanh toán theo đơn → NH lập kế hoạch → GĐ duyệt → NH chi → khớp sao kê
 * - Hàng (GOODS): lập phiếu rút theo lượng đã có hóa đơn (không chờ thanh toán) → kho xác nhận
 */
export const COMMERCIAL_LOT_FLOW: WorkflowFlowDef = {
    code: COMMERCIAL_LOT_FLOW_CODE,
    label: 'Mua lô',
    steps: [
        { key: 'approve', track: 'DOC', department: 'PURCHASE', title: 'Duyệt đơn mua lô', label: 'Duyệt đơn', requires: [], expectedHours: 24, action: { label: 'Duyệt đơn', path: '/commercial-purchases/lots/:caseId' } },
        { key: 'payReq', track: 'MONEY', department: 'PURCHASE', title: 'Lập đề nghị thanh toán đơn lô', label: 'Đề nghị TT', requires: ['approve'], expectedHours: 24, action: { label: 'Lập đề nghị', path: '/commercial-purchases/lots/:caseId?tab=payment-requests' } },
        { key: 'bankPlan', track: 'MONEY', department: 'BANKING', title: 'Lập kế hoạch thanh toán đơn lô', label: 'Kế hoạch TT', requires: ['payReq'], expectedHours: 24, action: { label: 'Lập kế hoạch', path: '/banking/payments?stage=PLAN' } },
        { key: 'directorApprove', track: 'MONEY', department: 'EXECUTIVE', title: 'Duyệt kế hoạch chi đơn lô', label: 'GĐ duyệt KH chi', requires: ['bankPlan'], expectedHours: 24, action: { label: 'Duyệt chi', path: '/banking/approvals' } },
        { key: 'pay', track: 'MONEY', department: 'BANKING', title: 'Chi tiền đơn lô cho NCC', label: 'Chi tiền', requires: ['payReq'], expectedHours: 24, action: { label: 'Ghi nhận chi', path: '/banking/payments?stage=PAY' } },
        { key: 'match', track: 'MONEY', department: 'BANKING', title: 'Khớp sao kê khoản chi đơn lô', label: 'Khớp sao kê', requires: ['pay'], expectedHours: 24, action: { label: 'Khớp sao kê', path: '/banking/reconcile' } },
        { key: 'invoice', track: 'DOC', department: 'PURCHASE', title: 'Nhận hóa đơn NCC đơn lô', label: 'Hóa đơn', requires: ['approve'], expectedHours: 72, action: { label: 'Nhận hóa đơn', path: '/commercial-purchases/lots/:caseId?tab=invoices' } },
        { key: 'withdraw', track: 'GOODS', department: 'PURCHASE', title: 'Lập phiếu rút lô', label: 'Phiếu rút', requires: ['approve'], expectedHours: 168, action: { label: 'Tạo phiếu rút', path: '/commercial-purchases/lots/:caseId?tab=withdrawals' } },
        { key: 'withdrawConfirm', track: 'GOODS', department: 'WAREHOUSE', title: 'Xác nhận phiếu rút lô', label: 'Kho xác nhận', requires: ['approve'], expectedHours: 24, action: { label: 'Xác nhận nhập kho', path: '/operations/inventory-receipts?status=DRAFT' } },
    ],
}

/** Dữ liệu cần đọc của một đơn lô để tính việc. */
export const COMMERCIAL_LOT_CASE_INCLUDE = {
    supplier: { select: { code: true, name: true } },
    lines: {
        select: {
            orderedQty: true,
            unitPrice: true,
            discountAmount: true,
            taxRate: true,
            product: { select: { code: true, name: true } },
            commercialLotPosition: { select: { invoicedQty: true, withdrawnQty: true } },
        },
        orderBy: { lineNo: 'asc' },
    },
    supplierInvoices: {
        where: { status: { not: 'VOIDED' } },
        select: { status: true, totalAmount: true, postedAt: true, createdAt: true },
    },
    termPaymentRequests: {
        select: {
            id: true,
            status: true,
            amountVnd: true,
            createdAt: true,
            approvedAt: true,
            returnedReason: true,
            plan: { select: { status: true, submittedAt: true, decidedAt: true, decisionNote: true } },
            payments: {
                select: {
                    amountVnd: true,
                    paidAt: true,
                    createdAt: true,
                    fundingSource: true,
                    reconciliations: { where: { reversedAt: null }, select: { reconciledAt: true } },
                },
            },
        },
    },
    commercialLotWithdrawals: {
        where: { status: { not: 'CANCELLED' } },
        select: { status: true, createdAt: true, confirmedAt: true, lines: { select: { actualQty: true } } },
    },
} satisfies Prisma.PurchaseOrderInclude

export type CommercialLotCaseRecord = Prisma.PurchaseOrderGetPayload<{ include: typeof COMMERCIAL_LOT_CASE_INCLUDE }>

const n = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? 0 : Number(v))
const earliest = (dates: (Date | null | undefined)[]) => dates.filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null
const latest = (dates: (Date | null | undefined)[]) => dates.filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null
const money = (v: number) => `${Math.round(v).toLocaleString('vi-VN')} đ`
const qty = (v: number) => Math.round(v).toLocaleString('vi-VN')

/** Đề nghị bị trả về mua hàng. */
const RETURNED = ['BANK_RETURNED']
/** Đề nghị chờ chi / đang chi (kế hoạch không chặn chi). */
const TO_PAY = ['APPROVED', 'BANK_VERIFIED', 'PARTIALLY_PAID', 'PENDING_BANK_PLAN', 'PENDING_DIRECTOR_APPROVAL', 'DIRECTOR_REJECTED']
/** Kế hoạch ngân hàng còn phải lập / lập lại (chưa có, nháp, GĐ trả lại). */
const planNeeded = (r: { plan?: { status: string } | null }) => !r.plan || r.plan.status === 'DRAFT' || r.plan.status === 'REJECTED'

/** Đề nghị thanh toán (kèm lần chi) như đọc trong COMMERCIAL_PAYMENT_REQUESTS_SELECT. */
type MoneyRequest = CommercialLotCaseRecord['termPaymentRequests'][number]

/**
 * Nhánh tiền của đơn mua thương mại (lô và lẻ dùng chung): đề nghị theo đơn → NH chi → khớp sao kê.
 * Song song: NH lập kế hoạch (bắt buộc với NH để GĐ biết dòng tiền) → GĐ duyệt kế hoạch; hai việc này
 * không chặn chi. Đề nghị đã chi đủ thì thôi cần kế hoạch.
 * `payable` = số phải trả của đơn (tổng đơn hoặc tổng hóa đơn nếu lớn hơn).
 */
export function commercialMoneyFacts(termPaymentRequests: MoneyRequest[], payable: number) {
    const requests = termPaymentRequests.filter((r) => r.status !== 'CANCELLED' && r.status !== 'DRAFT')
    const requested = requests.reduce((sum, r) => sum + n(r.amountVnd), 0)
    const unrequested = Math.max(payable - requested, 0)
    const returned = requests.find((r) => RETURNED.includes(r.status))
    const openRequests = requests.filter((r) => r.status !== 'PAID' && !RETURNED.includes(r.status))
    const rejected = openRequests.find((r) => r.plan?.status === 'REJECTED')
    const waitingPlan = openRequests.filter(planNeeded)
    const waitingDirector = openRequests.filter((r) => r.plan?.status === 'PENDING_APPROVAL')
    const toPay = requests.filter((r) => TO_PAY.includes(r.status))
    const payments = requests.flatMap((r) => r.payments)
    const bankPayments = payments.filter((p) => p.fundingSource === 'OWN_BANK')
    const unmatched = bankPayments.filter((p) => p.reconciliations.length === 0)
    const allPaid = requests.length > 0 && requests.every((r) => r.status === 'PAID')
    const steps: Record<string, WorkflowStepFact> = {
        payReq: {
            applicable: true,
            // Đề nghị có thể chia đợt: còn tiền chưa đề nghị mà các đợt trước đã chi hết thì lại tới lượt mua hàng.
            done: requests.length > 0 && !returned && (unrequested < 1 || !allPaid),
            doneAt: earliest(requests.map((r) => r.createdAt)),
            note: returned
                ? `Ngân hàng trả lại${returned.returnedReason ? ': ' + returned.returnedReason : ''}`
                : unrequested >= 1 && requests.length > 0
                  ? `Còn ${money(unrequested)} chưa đề nghị`
                  : null,
        },
        bankPlan: {
            applicable: true,
            done: requests.length > 0 && waitingPlan.length === 0,
            doneAt: latest(requests.map((r) => r.plan?.submittedAt)),
            note: rejected ? `Giám đốc trả lại kế hoạch${rejected.plan?.decisionNote ? ': ' + rejected.plan.decisionNote : ''}` : null,
        },
        directorApprove: {
            applicable: true,
            done: requests.length > 0 && waitingDirector.length === 0 && waitingPlan.length === 0,
            doneAt: latest(requests.map((r) => r.plan?.decidedAt ?? r.approvedAt)),
        },
        pay: {
            applicable: true,
            done: allPaid,
            doneAt: latest(payments.map((p) => p.paidAt)),
            note: toPay.some((r) => r.status === 'PARTIALLY_PAID') ? 'Mới chi một phần' : null,
        },
        match: {
            // Chỉ khoản chuyển từ tài khoản công ty mới có dòng sao kê để khớp.
            applicable: bankPayments.length > 0,
            done: bankPayments.length > 0 && unmatched.length === 0,
            doneAt: latest(bankPayments.flatMap((p) => p.reconciliations.map((r) => r.reconciledAt))),
            note: unmatched.length ? `${unmatched.length} lần chi chưa khớp sao kê` : null,
        },
    }
    return steps
}

/** Đọc chứng từ thật của đơn lô ra trạng thái từng bước. */
export function commercialLotCaseFacts(order: CommercialLotCaseRecord): WorkflowCaseFacts {
    const orderedQty = order.lines.reduce((sum, l) => sum + n(l.orderedQty), 0)
    const invoicedQty = order.lines.reduce((sum, l) => sum + n(l.commercialLotPosition?.invoicedQty), 0)
    const withdrawnQty = order.lines.reduce((sum, l) => sum + n(l.commercialLotPosition?.withdrawnQty), 0)

    const postedInvoices = order.supplierInvoices.filter((i) => i.status === 'POSTED')
    const draftInvoices = order.supplierInvoices.filter((i) => i.status === 'DRAFT')
    const invoicedAmount = postedInvoices.reduce((sum, i) => sum + n(i.totalAmount), 0)
    const payable = Math.max(Number(orderPayableAmount(order.lines)), invoicedAmount)

    const withdrawals = order.commercialLotWithdrawals
    const drafts = withdrawals.filter((w) => w.status === 'DRAFT')
    const draftQty = drafts.reduce((sum, w) => sum + w.lines.reduce((s, l) => s + n(l.actualQty), 0), 0)
    const toWithdraw = Math.max(orderedQty - withdrawnQty - draftQty, 0)
    const availableToWithdraw = Math.max(invoicedQty - withdrawnQty - draftQty, 0)
    const approved = order.status !== 'DRAFT'

    const steps: Record<string, WorkflowStepFact> = {
        approve: { applicable: true, done: approved, doneAt: order.approvedAt ?? null },
        ...commercialMoneyFacts(order.termPaymentRequests, payable),
        invoice: {
            applicable: true,
            done: postedInvoices.length > 0 && invoicedQty >= orderedQty,
            doneAt: latest(postedInvoices.map((i) => i.postedAt ?? i.createdAt)),
            note: draftInvoices.length
                ? `${draftInvoices.length} hóa đơn nháp chưa ghi sổ`
                : invoicedQty > 0 && invoicedQty < orderedQty
                  ? `Đã có hóa đơn ${qty(invoicedQty)}/${qty(orderedQty)}`
                  : null,
        },
        withdraw: {
            // Chỉ mở việc rút khi có lượng hóa đơn còn rút được; tiền không chặn nhánh hàng.
            applicable: availableToWithdraw > 0 || (orderedQty > 0 && toWithdraw <= 0),
            done: orderedQty > 0 && toWithdraw <= 0,
            doneAt: latest(withdrawals.map((w) => w.createdAt)),
            note: withdrawnQty > 0 || draftQty > 0 ? `Còn rút ${qty(toWithdraw)}` : null,
        },
        withdrawConfirm: {
            // Có phiếu rút thì mới có việc của kho; phiếu nháp mới lại mở việc.
            applicable: withdrawals.length > 0,
            done: withdrawals.length > 0 && drafts.length === 0,
            doneAt: latest(withdrawals.map((w) => w.confirmedAt)),
            note: drafts.length ? `${drafts.length} phiếu chờ xác nhận` : null,
        },
    }

    // Rút xong không đóng các việc thanh toán/đối soát còn dở.
    const completed = order.status === 'COMPLETED' && Object.values(steps).every((step) => !step.applicable || step.done)
    const products = [...new Set(order.lines.map((l) => l.product?.code ?? l.product?.name).filter(Boolean))].join(', ')
    const supplier = order.supplier?.code ?? order.supplier?.name
    return {
        caseId: order.id,
        caseCode: order.orderNo,
        title: `${order.orderNo} · ${order.supplier?.name ?? ''}`.trim(),
        detail: [products, orderedQty ? `${qty(orderedQty)} lít` : '', supplier].filter(Boolean).join(' · '),
        openedAt: order.createdAt,
        cancelled: order.status === 'CANCELLED',
        completed,
        completedAt: completed ? (latest(Object.values(steps).map((step) => step.doneAt)) ?? order.updatedAt) : null,
        steps,
    }
}
