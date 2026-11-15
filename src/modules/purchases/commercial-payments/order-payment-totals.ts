import { Prisma, SupplierInvoiceStatus } from '@prisma/client'
import { appliedPrepayAmount, orderPayableAmount, PREPAY_KEY_PREFIX } from './order-prepayments'

/** Include công nợ hóa đơn kèm các bút trừ tiền trả trước, để tính phần tiền đã chi còn chờ hóa đơn. */
export const OPEN_ITEM_WITH_PREPAY = {
    include: {
        entries: {
            where: { idempotencyKey: { startsWith: PREPAY_KEY_PREFIX } },
            select: { idempotencyKey: true, amountDelta: true },
        },
    },
} satisfies Prisma.PayableOpenItemDefaultArgs

/**
 * Số tiền của một đơn mua thương mại (lô hoặc lẻ). Thanh toán chạy riêng, đứng trước hóa đơn:
 * đề nghị theo đơn, chi trước; tiền chi tự trừ vào công nợ hóa đơn khi hóa đơn ghi sổ.
 * Phải trả = tổng đơn, hoặc tổng hóa đơn nếu lớn hơn.
 * Đã trả = phần công nợ hóa đơn đã tất toán + tiền trả trước còn chờ hóa đơn.
 */
export function commercialPaymentTotals(order: any) {
    const postedInvoices = (order.supplierInvoices ?? []).filter((invoice: any) => invoice.status === SupplierInvoiceStatus.POSTED)
    const orderAmount = Number(orderPayableAmount(order.lines ?? []))
    const invoicedAmount = postedInvoices.reduce(
        (sum: number, invoice: any) => sum + Number(invoice.openItem?.originalAmount ?? invoice.totalAmount ?? 0),
        0,
    )
    const invoiceOutstandingAmount = postedInvoices.reduce(
        (sum: number, invoice: any) => sum + Number(invoice.openItem?.outstandingAmount ?? invoice.totalAmount ?? 0),
        0,
    )
    const appliedPrepay = postedInvoices.reduce(
        (sum: number, invoice: any) => sum + Number(appliedPrepayAmount(invoice.openItem?.entries ?? [])),
        0,
    )
    const requests = (order.termPaymentRequests ?? []).filter((request: any) => request.status !== 'CANCELLED')
    // Lần chi của đề nghị đã hủy (nếu có) vẫn là tiền đã ra, nên tính trên mọi đề nghị theo đơn.
    const prepaid = (order.termPaymentRequests ?? [])
        .filter((request: any) => !request.supplierInvoiceId)
        .reduce(
            (sum: number, request: any) =>
                sum + (request.payments ?? []).reduce((paid: number, payment: any) => paid + Number(payment.amountVnd ?? 0), 0),
            0,
        )
    const unappliedPrepaidAmount = Math.max(prepaid - appliedPrepay, 0)
    const requestedAmount = requests.reduce((sum: number, request: any) => sum + Number(request.amountVnd ?? 0), 0)
    const payableAmount = Math.max(orderAmount, invoicedAmount)
    const paidAmount = Math.max(invoicedAmount - invoiceOutstandingAmount, 0) + unappliedPrepaidAmount
    const outstandingAmount = Math.max(payableAmount - paidAmount, 0)
    return {
        /** Tổng tiền theo đơn (sau chiết khấu, gồm thuế). */
        orderAmount,
        /** Tổng hóa đơn NCC đã ghi sổ. */
        invoicedAmount,
        /** Hóa đơn lệch đơn (dương = hóa đơn lớn hơn đơn); chỉ có nghĩa khi đã đủ hóa đơn. */
        invoiceDifferenceAmount: invoicedAmount - orderAmount,
        payableAmount,
        paidAmount,
        outstandingAmount,
        /** Công nợ hóa đơn còn phải trả. */
        invoiceOutstandingAmount,
        /** Tiền đã chi theo đơn, chưa có hóa đơn để trừ. */
        unappliedPrepaidAmount,
        /** Tổng các đề nghị chưa hủy và phần còn có thể đề nghị. */
        requestedAmount,
        unrequestedAmount: Math.max(payableAmount - requestedAmount, 0),
        isPaid: payableAmount > 0 && outstandingAmount <= 0,
    }
}
