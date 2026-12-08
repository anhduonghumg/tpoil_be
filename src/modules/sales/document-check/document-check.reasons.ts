/** Lý do in lại một chứng từ đã in / đã gửi khách (bắt buộc chọn khi in lại). File riêng để DTO nào cũng import được. */
export const REPRINT_REASONS = {
    LOST_MAIL: 'Thất lạc thư',
    CUSTOMER_REQUEST: 'Khách yêu cầu in lại',
    CONTENT_CHANGED: 'Nội dung đã đổi',
    INTERNAL_COPY: 'Bản lưu nội bộ (không gửi khách)',
    OTHER: 'Lý do khác',
} as const
export type ReprintReason = keyof typeof REPRINT_REASONS
export const REPRINT_REASON_KEYS = Object.keys(REPRINT_REASONS) as ReprintReason[]
