import { Injectable } from '@nestjs/common'
import { NotificationSeverity } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'

type TemplateDefinition = {
    moduleCode: string
    category: string
    severity: NotificationSeverity
    title: string
    body: string
    action?: string
}

export type NotificationKind = 'ACTION' | 'ALERT' | 'UPDATE'

function notificationTab(eventType: string): string {
    if (eventType.startsWith('operations.')) return 'OPERATIONS'
    // Đơn bán đối ứng cần đi mua: việc của bộ phận mua hàng.
    if (eventType === 'sales.order.requested') return 'PURCHASES'
    if (eventType.startsWith('purchase.payment.') || eventType.startsWith('purchase.settlement.') || eventType.startsWith('payment.')) return 'FINANCE'
    if (eventType.startsWith('purchase.')) return 'PURCHASES'
    if (
        eventType.startsWith('sales.transport.') ||
        eventType.startsWith('sales.delivery.') ||
        eventType.startsWith('sales.return.')
    ) {
        return 'OPERATIONS'
    }
    if (
        eventType.startsWith('sales.invoice.') ||
        eventType.startsWith('sales.reconciliation.') ||
        eventType.startsWith('sales.receivable.')
    ) {
        return 'FINANCE'
    }
    if (eventType.startsWith('sales.')) return 'SALES'
    return 'SYSTEM'
}

const TEMPLATES: Record<string, TemplateDefinition> = {
    'purchase.order.pending_approval': {
        moduleCode: 'purchases',
        category: 'PURCHASE_APPROVAL',
        severity: 'WARNING',
        title: 'Đơn mua {{orderNo}} đang chờ duyệt',
        body: '{{actorName}} đã tạo đơn mua lô {{orderNo}}.',
        action: 'REVIEW_PURCHASE_ORDER',
    },
    'purchase.order.approved': {
        moduleCode: 'purchases',
        category: 'PURCHASE_ORDER',
        severity: 'SUCCESS',
        title: 'Đơn mua {{orderNo}} đã được duyệt',
        body: 'Đơn mua lô {{orderNo}} đã được duyệt và chuyển sang bước nhận hóa đơn.',
        action: 'VIEW_PURCHASE_ORDER',
    },
    'purchase.order.cancelled': {
        moduleCode: 'purchases',
        category: 'PURCHASE_ORDER',
        severity: 'WARNING',
        title: 'Đơn mua {{orderNo}} đã bị hủy',
        body: 'Đơn mua lô {{orderNo}} đã bị hủy. Vui lòng kiểm tra lại.',
        action: 'VIEW_PURCHASE_ORDER',
    },
    'purchase.invoice.posted': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'INFO',
        title: 'Đã ghi nhận hóa đơn {{invoiceNo}}',
        body: 'Đơn {{orderNo}} đã có hóa đơn và cần lập đề nghị thanh toán.',
        action: 'VIEW_PURCHASE_PAYMENT',
    },
    'purchase.payment.plan_requested': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'WARNING',
        title: 'Đề nghị {{requestNo}} chờ chi, cần lập kế hoạch thanh toán',
        body: 'Mua hàng đã gửi đề nghị thanh toán của đơn {{orderNo}}. Ngân hàng lập kế hoạch chi trình giám đốc để nắm dòng tiền; chi tiền không phải chờ kế hoạch.',
        action: 'PLAN_PURCHASE_PAYMENT',
    },
    'purchase.payment.cancelled': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'WARNING',
        title: 'Đề nghị {{requestNo}} đã bị hủy',
        body: 'Đề nghị thanh toán của đơn {{orderNo}} đã bị hủy: {{cancelReason}}',
        action: 'VIEW_PURCHASE_PAYMENT',
    },
    'purchase.payment.approval_requested': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT_APPROVAL',
        severity: 'WARNING',
        title: 'Kế hoạch chi {{requestNo}} chờ duyệt',
        body: 'Ngân hàng đã lập kế hoạch thanh toán đơn {{orderNo}} (các đợt, ngày, tài khoản chi), đang chờ giám đốc duyệt.',
        action: 'REVIEW_PURCHASE_PAYMENT',
    },
    'purchase.payment.approved': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'SUCCESS',
        title: 'Kế hoạch chi {{requestNo}} đã được duyệt',
        body: 'Giám đốc đã duyệt kế hoạch thanh toán đơn {{orderNo}}, ngân hàng chi theo các đợt.',
        action: 'PROCESS_PURCHASE_PAYMENT',
    },
    'purchase.payment.plan_changed': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'INFO',
        title: 'Kế hoạch chi {{requestNo}} đã thay đổi',
        body: 'Ngân hàng sửa kế hoạch thanh toán đơn {{orderNo}} (đã duyệt trước đó, không cần duyệt lại): {{changeText}}.',
        action: 'VIEW_PURCHASE_PAYMENT',
    },
    'purchase.payment.rejected': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'ERROR',
        title: 'Kế hoạch chi {{requestNo}} bị trả lại',
        body: 'Giám đốc trả lại kế hoạch thanh toán đơn {{orderNo}}: {{rejectReason}}. Ngân hàng sửa kế hoạch rồi trình lại.',
        action: 'EDIT_PURCHASE_PAYMENT',
    },
    'purchase.payment.bank_returned': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'ERROR',
        title: 'Ngân hàng trả lại đề nghị {{requestNo}}',
        body: '{{returnedReason}}',
        action: 'EDIT_PURCHASE_PAYMENT',
    },
    'purchase.payment.recorded': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'INFO',
        title: 'Đã ghi nhận thanh toán đơn {{orderNo}}',
        body: 'Đã thanh toán {{amountText}} cho đề nghị {{requestNo}}.',
        action: 'VIEW_PURCHASE_PAYMENT',
    },
    'purchase.payment.completed': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'SUCCESS',
        title: 'Đơn {{orderNo}} đã thanh toán đủ',
        body: 'Đơn mua đã đủ điều kiện chuyển sang bước rút lô.',
        action: 'VIEW_PURCHASE_ORDER',
    },
    'purchase.withdrawal.confirm_requested': {
        moduleCode: 'purchases',
        category: 'PURCHASE_WITHDRAWAL',
        severity: 'WARNING',
        title: 'Phiếu rút lô {{withdrawalNo}} chờ kho xác nhận',
        body: 'Đơn {{orderNo}} rút {{qtyText}} về kho {{warehouseCode}}.',
        action: 'CONFIRM_LOT_WITHDRAWAL',
    },
    'purchase.settlement.refund_expected': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'WARNING',
        title: 'Đơn {{orderNo}}: NCC hoàn {{amountText}}',
        body: 'Quyết toán theo giá chính thức, nhà cung cấp phải hoàn tiền chênh lệch. Ngân hàng theo dõi tiền về và ghi nhận hoàn tiền.',
        action: 'RECORD_SUPPLIER_REFUND',
    },
    'purchase.settlement.refund_received': {
        moduleCode: 'purchases',
        category: 'PURCHASE_PAYMENT',
        severity: 'SUCCESS',
        title: 'Đơn {{orderNo}}: đã nhận NCC hoàn {{amountText}}',
        body: 'Ngân hàng đã ghi nhận tiền nhà cung cấp hoàn theo quyết toán.',
        action: 'VIEW_PURCHASE_ORDER',
    },
    'purchase.withdrawal.confirmed': {
        moduleCode: 'purchases',
        category: 'PURCHASE_WITHDRAWAL',
        severity: 'SUCCESS',
        title: 'Đã xác nhận rút lô {{withdrawalNo}}',
        body: 'Đơn {{orderNo}} đã rút hàng về kho {{warehouseCode}}.',
        action: 'VIEW_PURCHASE_WITHDRAWAL',
    },
    'purchase.withdrawal.cancelled': {
        moduleCode: 'purchases',
        category: 'PURCHASE_WITHDRAWAL',
        severity: 'WARNING',
        title: 'Phiếu rút {{withdrawalNo}} đã bị hủy',
        body: 'Phiếu rút thuộc đơn {{orderNo}} đã bị hủy.',
        action: 'VIEW_PURCHASE_ORDER',
    },
    'purchase.receipt.requested': {
        moduleCode: 'purchases',
        category: 'PURCHASE_RECEIPT',
        severity: 'WARNING',
        title: 'Đề nghị nhập hàng {{receiptNo}} chờ kho xác nhận',
        body: 'Đơn {{orderNo}} đề nghị nhập hàng về kho {{warehouseCode}}.',
        action: 'CONFIRM_PURCHASE_RECEIPT',
    },
    'purchase.receipt.confirmed': {
        moduleCode: 'purchases',
        category: 'PURCHASE_RECEIPT',
        severity: 'SUCCESS',
        title: 'Kho đã xác nhận nhập hàng {{receiptNo}}',
        body: 'Đơn {{orderNo}} đã nhập kho {{warehouseCode}} và cộng tồn.',
        action: 'VIEW_PURCHASE_ORDER',
    },
    'operations.receipt.adjustment_requested': {
        moduleCode: 'operations', category: 'PURCHASE_RECEIPT', severity: 'WARNING',
        title: 'Kho duyệt điều chỉnh {{receiptNo}}',
        body: 'Kho {{warehouseCode}}: tồn hiện tại {{previousQty}} L → đề nghị {{proposedQty}} L. Lý do: {{reason}}. Mua hàng vẫn tiếp tục xử lý hồ sơ.',
        action: 'CONFIRM_PURCHASE_RECEIPT',
    },
    'purchase.receipt.adjustment_approved': {
        moduleCode: 'purchases', category: 'PURCHASE_RECEIPT', severity: 'SUCCESS',
        title: 'Kho đã duyệt điều chỉnh {{receiptNo}}', body: 'Phần tồn kho đã được cập nhật theo yêu cầu. {{reviewNote}}', action: 'VIEW_PURCHASE_ORDER',
    },
    'purchase.receipt.adjustment_rejected': {
        moduleCode: 'purchases', category: 'PURCHASE_RECEIPT', severity: 'WARNING',
        title: 'Kho từ chối điều chỉnh {{receiptNo}}', body: 'Tồn kho giữ số đang ghi nhận. Lý do: {{reviewNote}}. Mua hàng kiểm tra và gửi lại yêu cầu.', action: 'VIEW_PURCHASE_ORDER',
    },
    'sales.order.requested': {
        moduleCode: 'purchases',
        category: 'SALES_ORDER',
        severity: 'WARNING',
        title: 'Đơn đặt hàng {{orderNo}} cần đi mua',
        body: 'Khách {{customerName}} đặt hàng, đề nghị mua hàng đặt hàng nhà cung cấp.',
        action: 'CREATE_PURCHASE_FOR_SALES_ORDER',
    },
    'sales.order.review_requested': {
        moduleCode: 'sales',
        category: 'SALES_ORDER_APPROVAL',
        severity: 'WARNING',
        title: 'Đơn bán {{orderNo}} chờ duyệt {{approvalTypeLabel}}',
        body: 'Khách {{customerName}}. {{reasonSummary}}',
        action: 'APPROVE_SALES_ORDER',
    },
    'sales.order.approved': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'SUCCESS',
        title: 'Đơn bán {{orderNo}} đã được duyệt',
        body: 'Đơn bán cho khách {{customerName}} đã được duyệt và sẵn sàng bước tiếp theo.',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.order.rejected': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'ERROR',
        title: 'Đơn bán {{orderNo}} bị từ chối',
        body: '{{deciderName}} từ chối ({{approvalTypeLabel}}): {{decisionNote}}',
        action: 'FIX_SALES_ORDER',
    },
    'sales.order.cancelled': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'WARNING',
        title: 'Đơn bán {{orderNo}} đã bị hủy',
        body: 'Đơn bán cho khách {{customerName}} đã bị hủy. {{reasonSummary}}',
        action: 'VIEW_SALES_ORDER',
    },
    'payment.insurance.approval_requested': {
        moduleCode: 'banking',
        category: 'INSURANCE_PAYMENT',
        severity: 'WARNING',
        title: 'Đề nghị thanh toán bảo hiểm {{requestNo}} chờ duyệt',
        body: '{{requesterName}} đề nghị chi {{amountText}} đ cho {{beneficiaryName}}: {{content}}.',
        action: 'APPROVE_INSURANCE_PAYMENT',
    },
    'payment.insurance.approved': {
        moduleCode: 'banking',
        category: 'INSURANCE_PAYMENT',
        severity: 'WARNING',
        title: 'Đề nghị {{requestNo}} đã duyệt — cần chuyển tiền bảo hiểm',
        body: 'Chuyển {{amountText}} đ cho {{beneficiaryName}} ({{beneficiaryAccount}}), rồi khớp sao kê. {{content}}.',
        action: 'PAY_INSURANCE_PAYMENT',
    },
    'payment.insurance.rejected': {
        moduleCode: 'banking',
        category: 'INSURANCE_PAYMENT',
        severity: 'ERROR',
        title: 'Đề nghị thanh toán bảo hiểm {{requestNo}} bị từ chối',
        body: 'Kế toán trưởng từ chối: {{note}}. Sửa lại đề nghị rồi gửi duyệt lại.',
        action: 'FIX_INSURANCE_PAYMENT',
    },
    'payment.insurance.bank_returned': {
        moduleCode: 'banking',
        category: 'INSURANCE_PAYMENT',
        severity: 'ERROR',
        title: 'Ngân hàng trả lại đề nghị bảo hiểm {{requestNo}}',
        body: 'Lý do: {{note}}. Bổ sung rồi gửi duyệt lại.',
        action: 'FIX_INSURANCE_PAYMENT',
    },
    'payment.insurance.paid': {
        moduleCode: 'banking',
        category: 'INSURANCE_PAYMENT',
        severity: 'SUCCESS',
        title: 'Đã chuyển tiền bảo hiểm {{requestNo}}',
        body: 'Ngân hàng đã chi {{amountText}} đ cho {{beneficiaryName}}.',
        action: 'VIEW_INSURANCE_PAYMENT',
    },
    'operations.charter.term_costs_estimated': {
        moduleCode: 'operations',
        category: 'SHIP_CHARTER',
        severity: 'WARNING',
        title: 'Đơn TERM {{orderNo}}: mua hàng đã dự tính phí giám định',
        body: 'Giám định {{inspectionText}}. Cần đăng ký giám định trên lệnh thuê tàu {{charterOrderNo}}.',
        action: 'REGISTER_CHARTER_COSTS',
    },
    'operations.charter.term_ship_required': {
        moduleCode: 'operations',
        category: 'SHIP_CHARTER',
        severity: 'WARNING',
        title: 'Đơn TERM {{orderNo}} có thuê tàu',
        body: '{{detailText}}. Cần hoàn thiện lệnh thuê tàu {{charterOrderNo}}: chọn tàu, xác nhận tàu, bảo hiểm, giám định.',
        action: 'COMPLETE_TERM_CHARTER',
    },
    'sales.transport.requested': {
        moduleCode: 'operations',
        category: 'SALES_TRANSPORT',
        severity: 'WARNING',
        title: 'Đơn {{orderNo}} có cước vận chuyển',
        body: 'Khách {{customerName}} — xe {{vehiclePlate}}, lái xe {{driverName}}. Cần kiểm tra kế hoạch vận chuyển.',
        action: 'VIEW_SALES_TRANSPORT_REQUEST',
    },
    'sales.transport.cancelled': {
        moduleCode: 'operations',
        category: 'SALES_TRANSPORT',
        severity: 'WARNING',
        title: 'Yêu cầu vận chuyển đơn {{orderNo}} đã hủy',
        body: 'Đơn bán đã hủy nên yêu cầu vận chuyển không còn hiệu lực.',
        action: 'VIEW_SALES_TRANSPORT_REQUEST',
    },
    'sales.order.stock_insufficient': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'WARNING',
        title: 'Đơn bán {{orderNo}} chưa giữ đủ hàng',
        body: 'Khách {{customerName}}. {{shortageSummary}}',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.order.hold_reallocated': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'WARNING',
        title: 'Đơn bán {{orderNo}} đang chờ bù {{qty}}',
        body: 'Khách {{customerName}}. Hàng đang giữ đã được phân bổ lại cho đơn {{recipientOrderNo}} theo phiếu {{reallocationNo}}. Đơn được ưu tiên bù khi có hàng về.',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.order.hold_backfilled': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'SUCCESS',
        title: 'Đơn bán {{orderNo}} đã được bù {{qty}}',
        body: 'Khách {{customerName}}. {{backfillSummary}}',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.order.oversell_requested': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'WARNING',
        title: 'Đơn bán {{orderNo}} xin bán vượt',
        body: 'Khách {{customerName}}. {{shortageSummary}} Lý do: {{note}}',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.order.oversell_decided': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'INFO',
        title: 'Đơn bán {{orderNo}}: {{decisionLabel}}',
        body: 'Khách {{customerName}}. {{decisionHint}} {{note}}',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.order.quota_override_requested': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'WARNING',
        title: 'Đơn bán {{orderNo}} xin vượt hạn mức bán',
        body: 'Khách {{customerName}}. {{quotaSummary}}. Lý do: {{note}}',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.order.quota_override_decided': {
        moduleCode: 'sales',
        category: 'SALES_ORDER',
        severity: 'INFO',
        title: 'Đơn bán {{orderNo}}: {{decisionLabel}}',
        body: 'Khách {{customerName}}. {{decisionHint}} {{note}}',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.delivery.ready': {
        moduleCode: 'sales',
        category: 'SALES_DELIVERY',
        severity: 'WARNING',
        title: 'Lệnh xuất {{deliveryNo}} chờ kho {{warehouseName}} xử lý',
        body: 'Đơn {{orderNo}} — khách {{customerName}}, xe {{vehiclePlate}}.',
        action: 'CONFIRM_SALES_DELIVERY',
    },
    'sales.withdrawal.review_requested': {
        moduleCode: 'sales',
        category: 'SALES_WITHDRAWAL',
        severity: 'WARNING',
        title: 'Yêu cầu rút {{requestNo}} đang chờ duyệt',
        body: 'Rút từ đơn lô {{orderNo}} — khách {{customerName}}.',
        action: 'APPROVE_SALES_WITHDRAWAL',
    },
    'sales.withdrawal.approved': {
        moduleCode: 'sales',
        category: 'SALES_WITHDRAWAL',
        severity: 'SUCCESS',
        title: 'Yêu cầu rút {{requestNo}} đã được duyệt',
        body: 'Rút từ đơn lô {{orderNo}} — khách {{customerName}}.',
        action: 'VIEW_SALES_WITHDRAWAL',
    },
    'sales.withdrawal.rejected': {
        moduleCode: 'sales',
        category: 'SALES_WITHDRAWAL',
        severity: 'ERROR',
        title: 'Yêu cầu rút {{requestNo}} bị từ chối',
        body: '{{decisionNote}}',
        action: 'FIX_SALES_WITHDRAWAL',
    },
    'sales.withdrawal.cancelled': {
        moduleCode: 'sales',
        category: 'SALES_WITHDRAWAL',
        severity: 'WARNING',
        title: 'Yêu cầu rút {{requestNo}} đã bị hủy',
        body: '{{reasonSummary}}',
        action: 'VIEW_SALES_WITHDRAWAL',
    },
    'sales.invoice.accounting_changed': {
        moduleCode: 'sales', category: 'SALES_INVOICE', severity: 'WARNING',
        title: 'Kế toán thay đổi nội dung hóa đơn {{invoiceNo}}',
        body: '{{reasonSummary}}. Sale/quản lý xác nhận lại; hóa đơn được phép phát hành ngay.',
        action: 'VIEW_SALES_INVOICE_CHANGE',
    },
    'sales.invoice.accounting_reviewed': {
        moduleCode: 'sales', category: 'SALES_INVOICE', severity: 'INFO',
        title: '{{decisionLabel}} thay đổi hóa đơn {{invoiceNo}}',
        body: '{{reasonSummary}}. Xác nhận này không thay đổi trạng thái phát hành hóa đơn.',
        action: 'VIEW_SALES_INVOICE_CHANGE',
    },
    'sales.invoice.issued': {
        moduleCode: 'sales',
        category: 'SALES_INVOICE',
        severity: 'SUCCESS',
        title: 'Đã phát hành hóa đơn {{invoiceNo}}',
        body: 'Khách {{customerName}} — chứng từ {{orderNo}}, tổng tiền {{grandTotal}}.',
        action: 'VIEW_SALES_INVOICE',
    },
    'sales.invoice.issue_failed': {
        moduleCode: 'sales',
        category: 'SALES_INVOICE',
        severity: 'ERROR',
        title: 'Phát hành hóa đơn {{invoiceNo}} thất bại',
        body: 'Khách {{customerName}}: {{errorMessage}}',
        action: 'RETRY_SALES_INVOICE',
    },
    'sales.invoice.cancelled': {
        moduleCode: 'sales',
        category: 'SALES_INVOICE',
        severity: 'WARNING',
        title: 'Hóa đơn {{invoiceNo}} đã bị hủy',
        body: 'Khách {{customerName}}: {{reasonSummary}}',
        action: 'VIEW_SALES_INVOICE',
    },
    'sales.promise.unusual': {
        moduleCode: 'sales', category: 'SALES_RECEIVABLE', severity: 'WARNING',
        title: '{{customerName}} · {{reason}}',
        body: 'Trước đó giữ hẹn {{baseline}} lần. Hẹn ngày {{due}}, còn thiếu {{remaining}} đồng.',
        action: 'VIEW_RECEIVABLES',
    },
    'sales.receivable.overdue': {
        moduleCode: 'sales',
        category: 'SALES_RECEIVABLE',
        severity: 'ERROR',
        title: 'Khách {{customerName}} có công nợ quá hạn',
        body: 'Tổng quá hạn {{overdueAmount}} — cần liên hệ thu hồi.',
        action: 'VIEW_RECEIVABLES',
    },
    'sales.receivable.lot_payment_plan': {
        moduleCode: 'sales',
        category: 'SALES_RECEIVABLE',
        severity: 'INFO',
        title: 'Đơn lô {{orderNo}} có lịch thanh toán riêng',
        body: 'Khách {{customerName}} — dự kiến {{totalAmount}} (gồm VAT). {{planSummary}}.',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.adjustment.review_requested': {
        moduleCode: 'sales',
        category: 'SALES_ORDER_ADJUSTMENT',
        severity: 'WARNING',
        title: 'Phiếu điều chỉnh {{adjustmentNo}} chờ duyệt',
        body: 'Đơn {{orderNo}} — khách {{customerName}}. Lý do: {{reason}}',
        action: 'REVIEW_SALES_ORDER_ADJUSTMENT',
    },
    'sales.adjustment.approved': {
        moduleCode: 'sales',
        category: 'SALES_ORDER_ADJUSTMENT',
        severity: 'SUCCESS',
        title: 'Phiếu điều chỉnh {{adjustmentNo}} đã được duyệt',
        body: 'Đơn {{orderNo}} — khách {{customerName}}. {{followUpSummary}}',
        action: 'VIEW_SALES_ORDER_ADJUSTMENT',
    },
    'sales.adjustment.rejected': {
        moduleCode: 'sales',
        category: 'SALES_ORDER_ADJUSTMENT',
        severity: 'ERROR',
        title: 'Phiếu điều chỉnh {{adjustmentNo}} bị từ chối',
        body: 'Đơn {{orderNo}}: {{decisionNote}}',
        action: 'FIX_SALES_ORDER_ADJUSTMENT',
    },
    'sales.reconciliation.variance': {
        moduleCode: 'sales',
        category: 'SALES_RECONCILIATION',
        severity: 'ERROR',
        title: 'Đối soát đơn {{orderNo}} có chênh lệch',
        body: 'Khách {{customerName}}: {{varianceSummary}}',
        action: 'RESOLVE_SALES_RECONCILIATION',
    },
    'sales.reconciliation.resolved': {
        moduleCode: 'sales',
        category: 'SALES_RECONCILIATION',
        severity: 'SUCCESS',
        title: 'Đối soát đơn {{orderNo}} đã hoàn tất',
        body: 'Khách {{customerName}} — đơn sẵn sàng lập hóa đơn.',
        action: 'VIEW_SALES_ORDER',
    },
    'sales.delivery.posted': {
        moduleCode: 'sales',
        category: 'SALES_DELIVERY',
        severity: 'SUCCESS',
        title: 'Kho {{warehouseName}} đã xuất theo lệnh {{deliveryNo}}',
        body: 'Đơn {{orderNo}} — khách {{customerName}} đã xuất kho, chuyển bước đối soát.',
        action: 'VIEW_SALES_DELIVERY',
    },
    'sales.return.requested': {
        moduleCode: 'sales',
        category: 'SALES_RETURN',
        severity: 'WARNING',
        title: 'Phiếu nhập trả {{returnNo}} chờ kho {{warehouseName}} nhận hàng',
        body: 'Đơn {{orderNo}} — khách {{customerName}} trả lại {{qtySummary}} theo phiếu điều chỉnh {{adjustmentNo}}.',
        action: 'CONFIRM_SALES_RETURN',
    },
    'sales.return.posted': {
        moduleCode: 'sales',
        category: 'SALES_RETURN',
        severity: 'SUCCESS',
        title: 'Kho {{warehouseName}} đã nhận hàng trả theo phiếu {{returnNo}}',
        body: 'Đơn {{orderNo}} — khách {{customerName}}: thực nhận {{qtySummary}}.',
        action: 'VIEW_SALES_RETURN',
    },
    'sales.return.cancelled': {
        moduleCode: 'sales',
        category: 'SALES_RETURN',
        severity: 'WARNING',
        title: 'Phiếu nhập trả {{returnNo}} đã hủy',
        body: 'Đơn {{orderNo}}: {{reasonSummary}}',
        action: 'VIEW_SALES_RETURN',
    },
    'sales.delivery.returned': {
        moduleCode: 'sales',
        category: 'SALES_DELIVERY',
        severity: 'ERROR',
        title: 'Kho {{warehouseName}} trả lại lệnh xuất {{deliveryNo}}',
        body: 'Đơn {{orderNo}} cần Sale chỉnh sửa: {{returnedReason}}',
        action: 'FIX_SALES_DELIVERY',
    },
    'purchase.receipt.rejected': {
        moduleCode: 'purchases',
        category: 'PURCHASE_RECEIPT',
        severity: 'WARNING',
        title: 'Đề nghị nhập hàng {{receiptNo}} bị hủy',
        body: 'Đề nghị nhập hàng của đơn {{orderNo}} đã bị hủy. Vui lòng kiểm tra lại.',
        action: 'VIEW_PURCHASE_ORDER',
    },
}

@Injectable()
export class NotificationTemplateService {
    constructor(private readonly prisma: PrismaService) {}

    async render(eventType: string, payload: Record<string, unknown>) {
        const stored = await this.prisma.notificationTemplate.findUnique({
            where: { code: eventType },
        })
        if (stored && !stored.enabled) return null
        const fallback = TEMPLATES[eventType] ?? {
            moduleCode: 'common',
            category: 'GENERAL',
            severity: NotificationSeverity.INFO,
            title: 'Có thông báo mới',
            body: '',
        }
        const template = stored
            ? {
                  moduleCode: stored.moduleCode,
                  category: stored.category,
                  severity: fallback.severity,
                  title: stored.titleTemplate,
                  body: stored.bodyTemplate,
                  action: stored.defaultAction ?? fallback.action,
              }
            : fallback

        const interpolate = (value: string) =>
            value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
                const replacement = payload[key]
                return typeof replacement === 'string' ||
                    typeof replacement === 'number' ||
                    typeof replacement === 'boolean'
                    ? String(replacement)
                    : ''
            })

        const kind: NotificationKind =
            payload.actionRequired === true
                ? 'ACTION'
                : template.severity === NotificationSeverity.ERROR
                  ? 'ALERT'
                  : 'UPDATE'
        const expiresAt =
            kind === 'ACTION'
                ? null
                : new Date(Date.now() + (kind === 'ALERT' ? 90 : 30) * 24 * 60 * 60 * 1_000)

        return {
            ...template,
            title: interpolate(template.title),
            body: interpolate(template.body),
            kind,
            tab: notificationTab(eventType),
            expiresAt,
        }
    }
}
