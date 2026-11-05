import { SalesApprovalType } from '@prisma/client'
import type { WorkItemResolveTarget } from 'src/modules/notifications/notification-outbox.service'

/*
 * Nguồn của các việc "Cần xử lý" trong phân hệ bán hàng. Nơi tạo việc (thông báo actionRequired)
 * và nơi đóng việc phải dùng cùng sourceType/sourceId/action, nên gom về một chỗ.
 */

/** Việc "duyệt đơn bán" của từng loại duyệt trong một vòng gửi duyệt (sales.order.review_requested). */
export function salesApprovalTaskTargets(
    orderId: string,
    types: SalesApprovalType[] = Object.values(SalesApprovalType),
    cycle?: number,
): WorkItemResolveTarget[] {
    return [...new Set(types)].map((type) => ({
        sourceType: 'SALES_ORDER_APPROVAL',
        sourceId: `${orderId}:${type}`,
        actions: ['APPROVE_SALES_ORDER'],
        sourceVersion: cycle ?? null,
    }))
}

/** Việc "sửa đơn bị từ chối" của Sale (sales.order.rejected). */
export function salesOrderFixTaskTarget(orderId: string): WorkItemResolveTarget {
    return { sourceType: 'SALES_ORDER', sourceId: orderId, actions: ['FIX_SALES_ORDER'] }
}

/** Việc "duyệt yêu cầu rút" (sales.withdrawal.review_requested). Gồm cả tên việc cũ VIEW_SALES_WITHDRAWAL. */
export function withdrawalApprovalTaskTarget(withdrawalId: string, cycle?: number): WorkItemResolveTarget {
    return {
        sourceType: 'SALES_WITHDRAWAL_APPROVAL',
        sourceId: withdrawalId,
        actions: ['APPROVE_SALES_WITHDRAWAL', 'VIEW_SALES_WITHDRAWAL'],
        sourceVersion: cycle ?? null,
    }
}

/** Việc "sửa yêu cầu rút bị từ chối" của Sale (sales.withdrawal.rejected). */
export function withdrawalFixTaskTarget(withdrawalId: string): WorkItemResolveTarget {
    return { sourceType: 'SALES_WITHDRAWAL', sourceId: withdrawalId, actions: ['FIX_SALES_WITHDRAWAL', 'VIEW_SALES_WITHDRAWAL'] }
}

/** Việc của kho (xác nhận xuất) và của Sale (sửa lệnh bị kho trả lại) trên một lệnh xuất. */
export function deliveryTaskTargets(deliveryId: string, version?: number): WorkItemResolveTarget[] {
    return [
        { sourceType: 'SALES_DELIVERY', sourceId: deliveryId, actions: ['CONFIRM_SALES_DELIVERY'], sourceVersion: version ?? null },
        { sourceType: 'SALES_DELIVERY_FIX', sourceId: deliveryId, actions: ['FIX_SALES_DELIVERY'], sourceVersion: version ?? null },
    ]
}

/** Việc của đội xe với một yêu cầu vận chuyển (sales.transport.requested). */
export function transportTaskTarget(transportRequestId: string): WorkItemResolveTarget {
    return { sourceType: 'SALES_TRANSPORT_REQUEST', sourceId: transportRequestId, actions: ['VIEW_SALES_TRANSPORT_REQUEST'] }
}

/** Việc "đi mua hàng cho đơn bán đối ứng" của mua hàng (sales.order.requested). */
export function purchaseForSalesOrderTaskTarget(orderId: string): WorkItemResolveTarget {
    return { sourceType: 'SALES_ORDER', sourceId: orderId, actions: ['CREATE_PURCHASE_FOR_SALES_ORDER'] }
}
