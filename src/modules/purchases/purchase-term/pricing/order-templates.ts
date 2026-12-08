/**
 * Mẫu đơn đặt hàng TERM theo NCC. Mỗi NCC có thể yêu cầu một mẫu riêng:
 * - STANDARD: "ĐƠN ĐẶT HÀNG" mẫu chung (các NCC mua theo MOPS, VD Hàng hải STS).
 * - HAI_LINH: "ĐỀ NGHỊ MUA HÀNG" của Hải Linh (cột giá bán lẻ, chiết khấu tạm tính, kho nhận hàng).
 *
 * Thêm mẫu cho NCC mới: thêm mã ở đây + nhận diện NCC trong termOrderTemplateOf,
 * rồi thêm hàm in cùng mã ở frontend (features/purchase-term/lib/printTermOrderDocuments.ts).
 * Mã mẫu được lưu trên từng đơn đã lập, nên in lại đơn cũ vẫn đúng mẫu lúc lập.
 */
export const TERM_ORDER_TEMPLATES = {
    STANDARD: { title: 'ĐƠN ĐẶT HÀNG', numberSuffix: '' },
    HAI_LINH: { title: 'ĐỀ NGHỊ MUA HÀNG', numberSuffix: '/HL' },
    /** Đơn in theo mẫu đơn của NCC lưu trong hệ thống (nội dung lưu ở PurchaseTermOrderDocument.content). */
    CUSTOM: { title: 'ĐƠN ĐẶT HÀNG', numberSuffix: '' },
} as const

export type TermOrderTemplateCode = keyof typeof TERM_ORDER_TEMPLATES

export function termOrderTemplateOf(order: { termProfile?: { pricingMethod?: string | null } | null }): TermOrderTemplateCode {
    if (order.termProfile?.pricingMethod === 'HAI_LINH') return 'HAI_LINH'
    return 'STANDARD'
}
