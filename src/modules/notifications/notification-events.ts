export const PURCHASE_NOTIFICATION_EVENTS = {
    ORDER_PENDING_APPROVAL: 'purchase.order.pending_approval',
    ORDER_APPROVED: 'purchase.order.approved',
    ORDER_CANCELLED: 'purchase.order.cancelled',
    INVOICE_POSTED: 'purchase.invoice.posted',
    PAYMENT_PLAN_REQUESTED: 'purchase.payment.plan_requested',
    PAYMENT_CANCELLED: 'purchase.payment.cancelled',
    PAYMENT_APPROVAL_REQUESTED: 'purchase.payment.approval_requested',
    PAYMENT_APPROVED: 'purchase.payment.approved',
    PAYMENT_REJECTED: 'purchase.payment.rejected',
    PAYMENT_BANK_RETURNED: 'purchase.payment.bank_returned',
    PAYMENT_RECORDED: 'purchase.payment.recorded',
    PAYMENT_COMPLETED: 'purchase.payment.completed',
    /** Bảng kê TERM đã gửi ngân hàng đủ các đợt của đề nghị: sự kiện lặng, chỉ đóng việc "Chi tiền". */
    PAYMENT_SENT_TO_BANK: 'purchase.payment.sent_to_bank',
    /** Kế hoạch đã duyệt được mở lại để điều chỉnh: sự kiện lặng, đóng việc "Chi tiền" cũ. */
    PAYMENT_PLAN_REVISED: 'purchase.payment.plan_revised',
    /** Ngân hàng sửa kế hoạch GĐ đã duyệt: giữ duyệt, chỉ báo GĐ + mua hàng đã đổi gì. */
    PAYMENT_PLAN_CHANGED: 'purchase.payment.plan_changed',
    /** Quyết toán TERM: NCC phải hoàn tiền chênh lệch, ngân hàng theo dõi tiền về. */
    SETTLEMENT_REFUND_EXPECTED: 'purchase.settlement.refund_expected',
    SETTLEMENT_REFUND_RECEIVED: 'purchase.settlement.refund_received',
    /** Mua hàng lập phiếu rút lô: kho xác nhận rút hàng về kho. */
    WITHDRAWAL_CONFIRM_REQUESTED: 'purchase.withdrawal.confirm_requested',
    WITHDRAWAL_CONFIRMED: 'purchase.withdrawal.confirmed',
    WITHDRAWAL_CANCELLED: 'purchase.withdrawal.cancelled',
    RECEIPT_REQUESTED: 'purchase.receipt.requested',
    RECEIPT_CONFIRMED: 'purchase.receipt.confirmed',
    RECEIPT_REJECTED: 'purchase.receipt.rejected',
    RECEIPT_ADJUSTMENT_REQUESTED: 'operations.receipt.adjustment_requested',
    RECEIPT_ADJUSTMENT_APPROVED: 'purchase.receipt.adjustment_approved',
    RECEIPT_ADJUSTMENT_REJECTED: 'purchase.receipt.adjustment_rejected',
    SALES_ORDER_REQUESTED: 'sales.order.requested',
} as const

export type PurchaseNotificationEvent =
    (typeof PURCHASE_NOTIFICATION_EVENTS)[keyof typeof PURCHASE_NOTIFICATION_EVENTS]

export const OPERATIONS_NOTIFICATION_EVENTS = {
    /** Mua hàng đã dự tính bảo hiểm/giám định cho hồ sơ TERM thuê tàu: vận hành cần đăng ký thật. */
    CHARTER_TERM_COSTS_ESTIMATED: 'operations.charter.term_costs_estimated',
    /** Đơn TERM có thuê tàu: vận hành hoàn thiện lệnh thuê tàu (chọn tàu, xác nhận, bảo hiểm, giám định). */
    CHARTER_TERM_SHIP_REQUIRED: 'operations.charter.term_ship_required',
} as const

/**
 * Đề nghị thanh toán phí bảo hiểm hàng hóa (luồng "Chi khác" gắn nguồn bảo hiểm):
 * Mua hàng/Vận hành lập → kế toán trưởng duyệt → ngân hàng chi + khớp sao kê.
 */
export const INSURANCE_PAYMENT_EVENTS = {
    APPROVAL_REQUESTED: 'payment.insurance.approval_requested',
    APPROVED: 'payment.insurance.approved',
    REJECTED: 'payment.insurance.rejected',
    BANK_RETURNED: 'payment.insurance.bank_returned',
    PAID: 'payment.insurance.paid',
} as const

export type OperationsNotificationEvent =
    (typeof OPERATIONS_NOTIFICATION_EVENTS)[keyof typeof OPERATIONS_NOTIFICATION_EVENTS]

/** Internal sales flow (SINGLE/LOT) — sales-implementation-spec v1.2 §13. */
export const SALES_NOTIFICATION_EVENTS = {
    ORDER_REVIEW_REQUESTED: 'sales.order.review_requested',
    ORDER_APPROVED: 'sales.order.approved',
    ORDER_REJECTED: 'sales.order.rejected',
    ORDER_CANCELLED: 'sales.order.cancelled',
    ORDER_STOCK_INSUFFICIENT: 'sales.order.stock_insufficient',
    ORDER_HOLD_REALLOCATED: 'sales.order.hold_reallocated',
    ORDER_HOLD_BACKFILLED: 'sales.order.hold_backfilled',
    ORDER_OVERSELL_REQUESTED: 'sales.order.oversell_requested',
    ORDER_OVERSELL_DECIDED: 'sales.order.oversell_decided',
    ORDER_QUOTA_OVERRIDE_REQUESTED: 'sales.order.quota_override_requested',
    ORDER_QUOTA_OVERRIDE_DECIDED: 'sales.order.quota_override_decided',
    DELIVERY_READY: 'sales.delivery.ready',
    DELIVERY_RETURNED: 'sales.delivery.returned',
    DELIVERY_POSTED: 'sales.delivery.posted',
    RECONCILIATION_VARIANCE: 'sales.reconciliation.variance',
    RECONCILIATION_RESOLVED: 'sales.reconciliation.resolved',
    WITHDRAWAL_REVIEW_REQUESTED: 'sales.withdrawal.review_requested',
    WITHDRAWAL_APPROVED: 'sales.withdrawal.approved',
    WITHDRAWAL_REJECTED: 'sales.withdrawal.rejected',
    WITHDRAWAL_CANCELLED: 'sales.withdrawal.cancelled',
    RECEIVABLE_OVERDUE: 'sales.receivable.overdue',
    /** Đơn lô có lịch thanh toán riêng vừa được duyệt: báo kế toán công nợ để theo dõi. */
    LOT_PAYMENT_PLAN: 'sales.receivable.lot_payment_plan',
    INVOICE_ISSUED: 'sales.invoice.issued',
    INVOICE_ISSUE_FAILED: 'sales.invoice.issue_failed',
    INVOICE_CANCELLED: 'sales.invoice.cancelled',
    TRANSPORT_REQUESTED: 'sales.transport.requested',
    TRANSPORT_CANCELLED: 'sales.transport.cancelled',
    ADJUSTMENT_REVIEW_REQUESTED: 'sales.adjustment.review_requested',
    ADJUSTMENT_APPROVED: 'sales.adjustment.approved',
    ADJUSTMENT_REJECTED: 'sales.adjustment.rejected',
    RETURN_REQUESTED: 'sales.return.requested',
    RETURN_POSTED: 'sales.return.posted',
    RETURN_CANCELLED: 'sales.return.cancelled',
} as const

export type SalesNotificationEvent =
    (typeof SALES_NOTIFICATION_EVENTS)[keyof typeof SALES_NOTIFICATION_EVENTS]

