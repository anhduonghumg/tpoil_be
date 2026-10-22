import { Prisma, SalesDeliveryStatus, SalesReturnStatus } from '@prisma/client'

/**
 * Tiến độ phần KHO của một phiếu điều chỉnh (hàng đã xuất rồi mới đổi lượng): phiếu xong phần
 * kho khi mọi lệnh xuất bổ sung còn hiệu lực đã ghi nhận và mọi phiếu nhập trả đã nhận hoặc đã
 * hủy. Phiếu "Đã áp dụng" khi xong cả kho lẫn hóa đơn (nếu có hóa đơn phải điều chỉnh).
 *
 * Hàm chỉ dùng transaction nên gọi được từ service kho, phiếu nhập trả lẫn phiếu điều chỉnh
 * mà không kéo các service đó phụ thuộc vòng vào nhau.
 *
 * @returns needsInvoiceDraft: kho vừa xong và còn hóa đơn điều chỉnh phải dựng — người gọi
 *          dựng nháp SAU khi transaction lưu (hóa đơn đi theo số thực tế của kho).
 */
export async function syncAdjustmentWarehouseState(tx: Prisma.TransactionClient, salesOrderAdjustmentId: string) {
    const adjustment = await tx.salesOrderAdjustment.findUniqueOrThrow({
        where: { id: salesOrderAdjustmentId },
        select: {
            requiresWarehouseCorrection: true,
            requiresInvoiceCorrection: true,
            invoiceCorrectedAt: true,
            warehouseCorrectedAt: true,
            appliedAt: true,
            deliveries: { select: { status: true } },
            returns: { select: { status: true } },
        },
    })
    if (!adjustment.requiresWarehouseCorrection) {
        return { warehouseDone: true, needsInvoiceDraft: false }
    }
    const liveDeliveries = adjustment.deliveries.filter((row) => row.status !== SalesDeliveryStatus.VOIDED)
    const warehouseDone =
        liveDeliveries.every((row) => row.status === SalesDeliveryStatus.POSTED) &&
        adjustment.returns.every(
            (row) => row.status === SalesReturnStatus.POSTED || row.status === SalesReturnStatus.CANCELLED,
        )
    const invoiceDone = !adjustment.requiresInvoiceCorrection || Boolean(adjustment.invoiceCorrectedAt)
    const now = new Date()
    await tx.salesOrderAdjustment.update({
        where: { id: salesOrderAdjustmentId },
        data: {
            warehouseCorrectedAt: warehouseDone ? (adjustment.warehouseCorrectedAt ?? now) : null,
            appliedAt: warehouseDone && invoiceDone ? (adjustment.appliedAt ?? now) : null,
        },
    })
    return { warehouseDone, needsInvoiceDraft: warehouseDone && !invoiceDone }
}
