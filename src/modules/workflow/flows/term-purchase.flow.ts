import { Prisma } from '@prisma/client'
import type { WorkflowCaseFacts, WorkflowFlowDef, WorkflowStepFact } from '../workflow.types'

export const TERM_PURCHASE_FLOW_CODE = 'TERM_PURCHASE'

/**
 * Luồng mua TERM: 4 nhánh chạy song song.
 * - Hồ sơ (DOC): giá tạm → đơn đặt hàng → (có hàng) bảng sếp, giá theo hóa đơn → giá chính thức → hoàn tất
 *   Bảng sếp lập ngay khi có bill (lấy giá Platts theo ngày bill), không chờ quyết toán.
 * - Tiền (MONEY): đề nghị thanh toán → NH lập kế hoạch → GĐ duyệt → chi theo bảng kê → khớp sao kê → quyết toán
 * - Tàu (SHIP): thuê tàu → xác nhận tàu → tàu cập → chốt chi phí (chỉ khi đi biển có thuê tàu)
 * - Hàng (GOODS): phiếu giao nhận → nhập kho → mở xuất (mở xuất chỉ khi kho giữ hàng chưa cho xuất)
 *
 * BGĐ không duyệt hồ sơ TERM (đã bỏ), chỉ duyệt đề nghị chi.
 */
export const TERM_PURCHASE_FLOW: WorkflowFlowDef = {
    code: TERM_PURCHASE_FLOW_CODE,
    label: 'Mua TERM',
    steps: [
        { key: 'estimate', track: 'DOC', department: 'PURCHASE', title: 'Lập bảng giá tạm', label: 'Giá tạm', requires: [], expectedHours: 24, action: { label: 'Lập bảng giá', path: '/purchase-terms/:caseId?tab=pricing' } },
        { key: 'orderDoc', track: 'DOC', department: 'PURCHASE', title: 'Sinh đơn đặt hàng', label: 'Đơn đặt hàng', requires: ['estimate'], expectedHours: 24, action: { label: 'Sinh đơn', path: '/purchase-terms/:caseId?tab=contract' } },
        { key: 'payReq', track: 'MONEY', department: 'PURCHASE', title: 'Lập đề nghị thanh toán', label: 'Đề nghị TT', requires: ['orderDoc'], expectedHours: 24, action: { label: 'Lập đề nghị', path: '/purchase-terms/:caseId?tab=payment' } },
        { key: 'bankPlan', track: 'MONEY', department: 'BANKING', title: 'Lập kế hoạch thanh toán TERM', label: 'Kế hoạch TT', requires: ['payReq'], expectedHours: 24, action: { label: 'Lập kế hoạch', path: '/banking/payments?stage=PLAN' } },
        { key: 'directorApprove', track: 'MONEY', department: 'EXECUTIVE', title: 'Duyệt kế hoạch chi TERM', label: 'GĐ duyệt KH chi', requires: ['bankPlan'], expectedHours: 24, action: { label: 'Duyệt chi', path: '/banking/approvals' } },
        { key: 'pay', track: 'MONEY', department: 'BANKING', title: 'Lập bảng kê chi, gửi ngân hàng', label: 'Chi tiền', requires: ['payReq'], expectedHours: 24, action: { label: 'Lập bảng kê', path: '/banking/payments?stage=PAY&source=TERM' } },
        { key: 'match', track: 'MONEY', department: 'BANKING', title: 'Khớp sao kê khoản chi TERM', label: 'Khớp sao kê', requires: ['pay'], expectedHours: 24, action: { label: 'Khớp sao kê', path: '/banking/reconcile' } },
        { key: 'charter', track: 'SHIP', department: 'OPERATIONS', title: 'Tạo đơn thuê tàu', label: 'Thuê tàu', requires: [], expectedHours: 48, action: { label: 'Tạo đơn thuê tàu', path: '/operations/charter-orders' } },
        { key: 'confirm', track: 'SHIP', department: 'OPERATIONS', title: 'Xác nhận tàu, bảo hiểm, giám định', label: 'Xác nhận tàu', requires: ['charter'], expectedHours: 72, action: { label: 'Xác nhận tàu', path: '/operations/charter-orders' } },
        { key: 'sail', track: 'SHIP', department: 'OPERATIONS', title: 'Theo dõi tàu đến cảng', label: 'Tàu cập cảng', requires: ['confirm'], expectedHours: 72, action: { label: 'Cập nhật tàu', path: '/purchase-terms/:caseId?tab=ship' } },
        { key: 'receipt', track: 'GOODS', department: 'PURCHASE', title: 'Lập phiếu giao nhận, yêu cầu nhập kho', label: 'Giao nhận', requires: ['sail', 'orderDoc'], expectedHours: 24, action: { label: 'Lập phiếu', path: '/purchase-terms/:caseId?tab=ship' } },
        { key: 'stockIn', track: 'GOODS', department: 'WAREHOUSE', title: 'Nhập kho hàng TERM', label: 'Nhập kho', requires: ['receipt'], expectedHours: 24, action: { label: 'Nhập kho', path: '/operations/inventory-receipts' } },
        { key: 'release', track: 'GOODS', department: 'WAREHOUSE', title: 'Mở xuất hàng đang giữ', label: 'Mở xuất', requires: ['stockIn'], expectedHours: 48, action: { label: 'Mở xuất', path: '/operations/inventory-receipts' } },
        { key: 'cost', track: 'SHIP', department: 'OPERATIONS', title: 'Chốt chi phí logistics TERM', label: 'Chốt chi phí', requires: ['sail'], expectedHours: 72, action: { label: 'Chốt chi phí', path: '/purchase-terms/:caseId?tab=ship' } },
        { key: 'billPrice', track: 'DOC', department: 'PURCHASE', title: 'Tính giá theo hóa đơn NCC', label: 'Giá theo HĐ', requires: ['receipt'], expectedHours: 72, action: { label: 'Tính giá', path: '/purchase-terms/:caseId?tab=pricing' } },
        { key: 'finalPrice', track: 'DOC', department: 'PURCHASE', title: 'Tính bảng giá chính thức', label: 'Giá chính thức', requires: ['billPrice', 'receipt'], expectedHours: 72, action: { label: 'Tính giá', path: '/purchase-terms/:caseId?tab=pricing' } },
        { key: 'settle', track: 'MONEY', department: 'PURCHASE', title: 'Quyết toán chênh lệch với NCC', label: 'Quyết toán', requires: ['finalPrice', 'match'], expectedHours: 72, action: { label: 'Quyết toán', path: '/purchase-terms/:caseId?tab=payment' } },
        { key: 'refund', track: 'MONEY', department: 'BANKING', title: 'Ghi nhận NCC hoàn tiền', label: 'NCC hoàn tiền', requires: ['settle'], expectedHours: 72, action: { label: 'Ghi nhận', path: '/purchase-terms/:caseId?tab=payment' } },
        { key: 'boss', track: 'DOC', department: 'PURCHASE', title: 'Lập bảng sếp', label: 'Bảng sếp', requires: ['receipt'], expectedHours: 48, action: { label: 'Lập bảng sếp', path: '/purchase-terms/:caseId?tab=boss' } },
        { key: 'complete', track: 'DOC', department: 'PURCHASE', title: 'Hoàn tất hồ sơ TERM', label: 'Hoàn tất', requires: ['boss', 'settle', 'cost'], expectedHours: 24, action: { label: 'Hoàn tất', path: '/purchase-terms/:caseId' } },
    ],
}

/** Dữ liệu cần đọc của một đơn TERM để tính việc. */
export const TERM_CASE_INCLUDE = {
    termProfile: { select: { transportMode: true, charterRequired: true, flowType: true, pricingMethod: true } },
    supplier: { select: { code: true, name: true } },
    lines: { select: { orderedQty: true, product: { select: { code: true, name: true } } }, orderBy: { lineNo: 'asc' } },
    pricingRuns: {
        select: { status: true, postedAt: true, createdAt: true, updatedAt: true, stages: { select: { stageType: true, totalAmountVnd: true, temporaryAmountVnd: true } } },
        orderBy: { createdAt: 'desc' },
    },
    termOrderDocuments: { select: { status: true, createdAt: true } },
    termPaymentRequests: {
        select: {
            status: true,
            amountVnd: true,
            createdAt: true,
            updatedAt: true,
            approvedAt: true,
            bankCheckedAt: true,
            returnedReason: true,
            plan: { select: { status: true, submittedAt: true, decidedAt: true, decisionNote: true } },
            batchItems: { select: { status: true, bankTransactionId: true, updatedAt: true } },
        },
    },
    termBankInstructions: { select: { status: true, updatedAt: true } },
    termSettlementAdjustments: { select: { status: true, adjustmentType: true, confirmedAt: true, receivedAt: true, updatedAt: true } },
    shipments: { select: { status: true, eta: true, arrivedAt: true } },
    shipCharterOrders: { select: { status: true, createdAt: true, updatedAt: true, laycanTo: true } },
    termLogisticsCosts: { select: { status: true, updatedAt: true } },
    receipts: { select: { status: true, createdAt: true, stockInRequestedAt: true, stockPostedAt: true, issueHeld: true, issueReleasedAt: true } },
} satisfies Prisma.PurchaseOrderInclude

export type TermCaseRecord = Prisma.PurchaseOrderGetPayload<{ include: typeof TERM_CASE_INCLUDE }>

const n = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? 0 : Number(v))
const earliest = (dates: (Date | null | undefined)[]) => dates.filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null
const latest = (dates: (Date | null | undefined)[]) => dates.filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null

/** Trạng thái đề nghị thanh toán đã qua từng mốc. */
const PAY_SUBMITTED = ['PENDING_BANK_PLAN', 'PENDING_DIRECTOR_APPROVAL', 'APPROVED', 'DIRECTOR_REJECTED', 'SUBMITTED', 'BANK_VERIFIED', 'IN_BATCH', 'SENT_TO_BANK', 'PARTIALLY_PAID', 'PAID']
const PAY_PLANNED = ['PENDING_DIRECTOR_APPROVAL', 'APPROVED', 'BANK_VERIFIED', 'IN_BATCH', 'SENT_TO_BANK', 'PARTIALLY_PAID', 'PAID']
const PAY_APPROVED = ['APPROVED', 'IN_BATCH', 'SENT_TO_BANK', 'PARTIALLY_PAID', 'PAID']
const PAY_SENT = ['SENT_TO_BANK', 'PARTIALLY_PAID', 'PAID']
const CHARTER_CONFIRMED = ['CONFIRMED', 'APPENDIX_CREATED', 'IN_PROGRESS', 'COMPLETED']

/** Đọc chứng từ thật của đơn TERM ra trạng thái từng bước. */
export function termCaseFacts(order: TermCaseRecord): WorkflowCaseFacts {
    const profile = order.termProfile
    const needEstimate = (profile?.flowType ?? 'ESTIMATE_FIRST') === 'ESTIMATE_FIRST'
    // Kiểu Hải Linh: mua lại tại kho NCC — không thuê tàu, không tạm tính lần 2 (giá chính thức tính theo hóa đơn NCC).
    const haiLinh = profile?.pricingMethod === 'HAI_LINH'
    const hasShip = !haiLinh && profile?.transportMode === 'SEA' && !!profile?.charterRequired

    // Bước giá không có cột thời gian: lấy theo lần tính giá chứa bước đó (giá tạm = lúc tạo, bước sau = lần cập nhật).
    const stageAt = (type: string) =>
        earliest(order.pricingRuns.filter((r) => r.stages.some((s) => s.stageType === type)).map((r) => (type === 'ESTIMATE' ? r.createdAt : r.updatedAt)))
    // Lần tính giá mới nhất có bảng chính thức (pricingRuns đã xếp mới nhất trước).
    const finalStage = order.pricingRuns.flatMap((r) => r.stages).find((s) => s.stageType === 'FINAL')

    const requests = order.termPaymentRequests.filter((r) => r.status !== 'CANCELLED')
    const submitted = requests.filter((r) => PAY_SUBMITTED.includes(r.status))
    // Kế hoạch (bắt buộc với NH để GĐ biết dòng tiền) không chặn chi. Đề nghị đã chi đủ / bị trả thì thôi cần.
    const openRequests = requests.filter((r) => r.status !== 'PAID' && r.status !== 'BANK_RETURNED')
    const planNeeded = (r: (typeof requests)[number]) => !r.plan || r.plan.status === 'DRAFT' || r.plan.status === 'REJECTED'
    const planned = requests.filter((r) => r.plan && !planNeeded(r))
    const approved = requests.filter((r) => r.plan?.status === 'APPROVED')
    const batchItems = requests.flatMap((r) => r.batchItems).filter((i) => i.status !== 'CANCELLED' && i.status !== 'FAILED')
    const sentItems = batchItems.filter((i) => i.status !== 'PENDING' || !!i.bankTransactionId)
    const instructions = order.termBankInstructions.filter((i) => i.status !== 'CANCELLED')
    const paidOut = requests.some((r) => PAY_SENT.includes(r.status)) || sentItems.length > 0 || instructions.some((i) => i.status !== 'DRAFT')
    const fullyMatched =
        requests.some((r) => r.status === 'PAID') ||
        (batchItems.length > 0 && batchItems.every((i) => i.status === 'PAID')) ||
        instructions.some((i) => i.status === 'MATCHED')

    const charters = order.shipCharterOrders.filter((c) => c.status !== 'CANCELLED')
    const shipments = order.shipments.filter((s) => s.status !== 'VOID')
    const receipts = order.receipts.filter((r) => r.status !== 'VOID')
    const confirmedReceipts = receipts.filter((r) => r.status === 'CONFIRMED')
    const draftReceipts = receipts.filter((r) => r.status === 'DRAFT')
    const costs = order.termLogisticsCosts.filter((c) => c.status !== 'VOID')
    const draftCosts = costs.filter((c) => c.status === 'DRAFT')
    const heldReceipts = confirmedReceipts.filter((r) => r.issueHeld || r.issueReleasedAt)

    // Quyết toán: so số đã đề nghị chi với giá chính thức, như logic "bước tiếp theo" cũ.
    const paymentAmount = n(requests[0]?.amountVnd)
    const finalAmount = n(finalStage?.totalAmountVnd ?? finalStage?.temporaryAmountVnd)
    const hasDifference = !!finalStage && Math.abs(finalAmount - paymentAmount) >= 1
    const adjustments = order.termSettlementAdjustments.filter((a) => a.status !== 'CANCELLED')
    const confirmedAdj = adjustments.filter((a) => a.status === 'CONFIRMED')
    const refunds = confirmedAdj.filter((a) => a.adjustmentType === 'REFUND')

    const rejected = openRequests.find((r) => r.plan?.status === 'REJECTED')
    const returned = requests.find((r) => r.status === 'BANK_RETURNED')
    const eta = earliest([...shipments.map((s) => s.eta), ...charters.map((c) => c.laycanTo)])
    const arrivedAt = earliest(shipments.map((s) => s.arrivedAt))

    const steps: Record<string, WorkflowStepFact> = {
        estimate: { applicable: needEstimate, done: !!stageAt('ESTIMATE'), doneAt: stageAt('ESTIMATE') },
        orderDoc: {
            applicable: true,
            done: order.termOrderDocuments.some((d) => d.status === 'ACTIVE'),
            doneAt: earliest(order.termOrderDocuments.filter((d) => d.status === 'ACTIVE').map((d) => d.createdAt)),
        },
        payReq: {
            applicable: true,
            done: submitted.length > 0,
            doneAt: earliest(submitted.map((r) => r.createdAt)),
            note: returned ? `Ngân hàng trả lại${returned.returnedReason ? ': ' + returned.returnedReason : ''}` : requests.some((r) => r.status === 'DRAFT') ? 'Có đề nghị nháp chưa gửi' : null,
        },
        bankPlan: {
            applicable: true,
            // Mọi đề nghị còn chờ chi đều đã có kế hoạch gửi GĐ (đề nghị đã chi đủ không cần nữa).
            done: submitted.length > 0 && openRequests.every((r) => !planNeeded(r)),
            doneAt: earliest(planned.map((r) => r.plan?.submittedAt ?? r.bankCheckedAt)),
            note: rejected ? `Giám đốc trả lại kế hoạch${rejected.plan?.decisionNote ? ': ' + rejected.plan.decisionNote : ''}` : null,
        },
        directorApprove: {
            applicable: true,
            done: submitted.length > 0 && openRequests.every((r) => r.plan?.status === 'APPROVED'),
            doneAt: earliest(approved.map((r) => r.plan?.decidedAt ?? r.approvedAt)),
        },
        pay: { applicable: true, done: paidOut, doneAt: earliest([...sentItems.map((i) => i.updatedAt), ...instructions.map((i) => i.updatedAt)]) },
        match: {
            applicable: true,
            done: fullyMatched,
            doneAt: latest([...batchItems.map((i) => i.updatedAt), ...instructions.map((i) => i.updatedAt)]),
            note: requests.some((r) => r.status === 'PARTIALLY_PAID') ? 'Mới chi một phần' : null,
        },
        charter: { applicable: hasShip, done: charters.length > 0, doneAt: earliest(charters.map((c) => c.createdAt)) },
        confirm: {
            applicable: hasShip,
            done: charters.some((c) => CHARTER_CONFIRMED.includes(c.status)),
            doneAt: earliest(charters.filter((c) => CHARTER_CONFIRMED.includes(c.status)).map((c) => c.updatedAt)),
        },
        sail: {
            applicable: hasShip,
            // Chưa có nút nhập ngày tàu cập: có phiếu giao nhận thì coi như tàu đã cập.
            done: !!arrivedAt || receipts.length > 0,
            doneAt: arrivedAt ?? earliest(receipts.map((r) => r.createdAt)),
            expectedAt: eta,
            note: eta ? null : 'Chưa có ETA',
        },
        receipt: {
            applicable: true,
            done: confirmedReceipts.length > 0 && draftReceipts.length === 0 && confirmedReceipts.every((r) => r.stockInRequestedAt || r.stockPostedAt),
            doneAt: latest(confirmedReceipts.map((r) => r.stockInRequestedAt ?? r.stockPostedAt)),
            note: draftReceipts.length ? `${draftReceipts.length} phiếu đang nháp` : confirmedReceipts.some((r) => !r.stockInRequestedAt && !r.stockPostedAt) ? 'Phiếu đã xác nhận, chưa yêu cầu nhập kho' : null,
        },
        stockIn: {
            applicable: true,
            done: confirmedReceipts.length > 0 && confirmedReceipts.every((r) => r.stockPostedAt),
            doneAt: latest(confirmedReceipts.map((r) => r.stockPostedAt)),
        },
        release: {
            // Chỉ có việc mở xuất khi kho nhập mà chọn giữ hàng chưa cho xuất.
            applicable: heldReceipts.length > 0,
            done: heldReceipts.length > 0 && heldReceipts.every((r) => !r.issueHeld),
            doneAt: latest(heldReceipts.map((r) => r.issueReleasedAt)),
        },
        cost: {
            applicable: hasShip,
            done: costs.length > 0 && draftCosts.length === 0,
            doneAt: latest(costs.map((c) => c.updatedAt)),
            note: draftCosts.length ? `${draftCosts.length} chi phí chưa duyệt` : costs.length === 0 ? 'Chưa nhập chi phí' : null,
        },
        billPrice: { applicable: !haiLinh, done: !!stageAt('BILL_NORMALIZE'), doneAt: stageAt('BILL_NORMALIZE') },
        finalPrice: { applicable: true, done: !!stageAt('FINAL'), doneAt: stageAt('FINAL') },
        settle: {
            applicable: true,
            done: !!finalStage && (!hasDifference || confirmedAdj.length > 0),
            doneAt: confirmedAdj.length ? earliest(confirmedAdj.map((a) => a.confirmedAt ?? a.updatedAt)) : stageAt('FINAL'),
            note: hasDifference ? `Chênh lệch ${Math.round(Math.abs(finalAmount - paymentAmount)).toLocaleString('vi-VN')} đ` : null,
        },
        refund: {
            applicable: refunds.length > 0,
            done: refunds.length > 0 && refunds.every((a) => a.receivedAt),
            doneAt: latest(refunds.map((a) => a.receivedAt)),
        },
        boss: { applicable: true, done: !!stageAt('BOSS_SHEET'), doneAt: stageAt('BOSS_SHEET') },
        complete: {
            // Chỉ xong khi mua hàng bấm "Hoàn tất" (đơn COMPLETED). Bảng chính thức ghi sổ (run POSTED) mới là
            // bước giá, chưa phải hết hồ sơ: còn quyết toán, bảng sếp, chi phí.
            applicable: true,
            done: order.status === 'COMPLETED',
            doneAt: order.status === 'COMPLETED' ? order.updatedAt : null,
        },
    }

    const totalQty = order.lines.reduce((sum, l) => sum + n(l.orderedQty), 0)
    // Danh sách việc chỉ hiện mã hàng, mã NCC (quy ước chung của các màn); tên đầy đủ để ở tiêu đề hồ sơ.
    const products = [...new Set(order.lines.map((l) => l.product?.code ?? l.product?.name).filter(Boolean))].join(', ')
    const supplier = order.supplier?.code ?? order.supplier?.name
    return {
        caseId: order.id,
        caseCode: order.orderNo,
        title: `${order.orderNo} · ${order.supplier?.name ?? ''}`.trim(),
        detail: [products, totalQty ? `${Math.round(totalQty).toLocaleString('vi-VN')} lít` : '', supplier].filter(Boolean).join(' · '),
        openedAt: order.createdAt,
        cancelled: order.status === 'CANCELLED',
        completed: order.status === 'COMPLETED',
        completedAt: order.status === 'COMPLETED' ? order.updatedAt : null,
        steps,
    }
}
