import { TermPaymentRequestStatus } from '@prisma/client'

/**
 * Trạng thái đề nghị thanh toán chỉ theo dõi TIỀN: Chờ chi → Chi một phần → Đã chi (và Trả lại / Hủy).
 * Kế hoạch thanh toán của ngân hàng và việc giám đốc duyệt kế hoạch nằm ở PaymentRequestPlan.status,
 * chỉ để mua hàng và sếp biết ngân hàng định chi thế nào: KHÔNG chặn chi tiền hay khớp sao kê.
 *
 * Đề nghị vừa gửi mang trạng thái APPROVED (tên cũ), hiển thị là "Chờ chi": dùng lại trạng thái mà mọi
 * chỗ chi tiền / khớp sao kê vốn đã nhận, thay vì thêm trạng thái mới.
 */
export const REQUEST_OPEN_STATUS = TermPaymentRequestStatus.APPROVED

/**
 * Đề nghị còn được chi. Gồm cả trạng thái cũ thời kế hoạch là điều kiện (chờ lập kế hoạch, chờ GĐ duyệt,
 * GĐ trả lại) để dữ liệu chưa chuyển vẫn chi được.
 */
export const PAYABLE_REQUEST_STATUSES: TermPaymentRequestStatus[] = [
    TermPaymentRequestStatus.APPROVED,
    TermPaymentRequestStatus.BANK_VERIFIED,
    TermPaymentRequestStatus.PARTIALLY_PAID,
    TermPaymentRequestStatus.PENDING_BANK_PLAN,
    TermPaymentRequestStatus.PENDING_DIRECTOR_APPROVAL,
    TermPaymentRequestStatus.DIRECTOR_REJECTED,
]

/** Ngân hàng lập / sửa kế hoạch được khi đề nghị chưa chi xong, chưa bị trả lại hay hủy. */
export const PLANNABLE_REQUEST_STATUSES: TermPaymentRequestStatus[] = [
    ...PAYABLE_REQUEST_STATUSES,
    TermPaymentRequestStatus.IN_BATCH,
    TermPaymentRequestStatus.SENT_TO_BANK,
]

/** Tóm tắt kế hoạch thanh toán kèm đề nghị ở màn mua hàng: mua hàng và sếp biết ngân hàng định chi thế nào. */
export const PLAN_SUMMARY_INCLUDE = {
    select: {
        status: true,
        version: true,
        submittedAt: true,
        decidedAt: true,
        decisionNote: true,
        lines: {
            orderBy: [{ sortOrder: 'asc' as const }, { plannedDate: 'asc' as const }],
            select: {
                id: true,
                plannedDate: true,
                amountVnd: true,
                method: true,
                status: true,
                lenderBankName: true,
                bankAccount: { select: { bankCode: true, accountNo: true } },
            },
        },
    },
}
