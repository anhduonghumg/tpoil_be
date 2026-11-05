/**
 * Lý do điều chỉnh / thay thế hóa đơn theo quy định của CQT (Phụ lục XVII, căn cứ Điều 10
 * Thông tư 91). MISA nhận mã số ở trường `AdjustReplaceReasonCode` và bắt buộc với mọi hóa
 * đơn điều chỉnh / thay thế. Danh sách chép từ chính ô chọn của meInvoice.
 */
export const ADJUST_REPLACE_REASONS = [
    { code: 1, kind: 'ADJUSTMENT', name: 'Điều chỉnh giá trị quyết toán dự án đầu tư khi có sự thay đổi về đơn giá, khối lượng; điều chỉnh giá bán theo quy định của pháp luật chuyên ngành', basis: 'Điểm a.1, khoản 5 Điều 10 TT91' },
    { code: 2, kind: 'ADJUSTMENT', name: 'Điều chỉnh giá trị, khối lượng trên cơ sở kết luận của cơ quan nhà nước có thẩm quyền theo quy định của pháp luật có liên quan', basis: 'Điểm a.2, khoản 5 Điều 10 TT91' },
    { code: 3, kind: 'ADJUSTMENT', name: 'Điều chỉnh giá bán buôn điện giữa Tập đoàn Điện lực Việt Nam với các Tổng công ty Điện lực và giữa các Tổng công ty Điện lực với các Công ty Điện lực', basis: 'Điểm a.3, khoản 5 Điều 10 TT91' },
    { code: 4, kind: 'ADJUSTMENT', name: 'Điều chỉnh do chiết khấu thương mại', basis: 'Điểm b, khoản 5 Điều 10 TT91' },
    { code: 5, kind: 'ADJUSTMENT', name: 'Điều chỉnh do trả lại hàng hóa không phải là tài sản thuộc diện phải đăng ký quyền sử dụng, quyền sở hữu theo quy định của pháp luật và tài sản đã được đăng ký theo tên người mua', basis: 'Điểm c.1, khoản 5 Điều 10 TT91' },
    { code: 6, kind: 'REPLACEMENT', name: 'Thay thế do trả lại hàng hóa là tài sản thuộc diện phải đăng ký quyền sử dụng, quyền sở hữu theo quy định của pháp luật và tài sản đã được đăng ký theo tên người mua', basis: 'Điểm c.2, khoản 5 Điều 10 TT91' },
    { code: 7, kind: 'ADJUSTMENT', name: 'Điều chỉnh do hoàn phí, giảm phí, giảm hoa hồng môi giới bảo hiểm và các khoản chi để giảm thu khác theo quy định của pháp luật kinh doanh bảo hiểm', basis: 'Điểm c.3, khoản 5 Điều 10 TT91' },
    { code: 8, kind: 'ADJUSTMENT', name: 'Điều chỉnh do huỷ hoặc chấm dứt giao dịch và hủy một phần việc cung cấp dịch vụ khi thu tiền trước cho nhiều kỳ', basis: 'Điểm c.4, khoản 5 Điều 10 TT91' },
    { code: 9, kind: 'ADJUSTMENT', name: 'Điều chỉnh do hoàn phí của tổ chức tín dụng, tổ chức cung ứng dịch vụ thanh toán không dùng tiền mặt khi thực hiện hoạt động ngân hàng, cung ứng dịch vụ thanh toán không dùng tiền mặt đã lập hóa đơn thu phí dịch vụ', basis: 'Điểm d, khoản 5 Điều 10 TT91' },
    { code: 10, kind: 'ADJUSTMENT', name: 'Điều chỉnh đối với dịch vụ viễn thông thanh toán bằng thẻ trả trước dịch vụ viễn thông di động (cước trả sau, nhắn tin ủng hộ từ thiện, dịch vụ viễn thông khác, bán thẻ cào)', basis: 'Điểm đ, khoản 5 Điều 10 TT91' },
    { code: 11, kind: 'ADJUSTMENT', name: 'Điều chỉnh do có sự thay đổi về giá trị bán khí thiên nhiên thực tế do phải quy đổi ra Việt Nam đồng khi thanh toán thực tế', basis: 'Điểm e, khoản 5 Điều 10 TT91' },
    { code: 12, kind: 'ADJUSTMENT', name: 'Điều chỉnh đối với hóa đơn đổi, hoàn chứng từ vận chuyển hàng không', basis: 'Điểm d, khoản 1 Điều 10 TT91' },
    { code: 13, kind: 'BOTH', name: 'Điều chỉnh/thay thế cho hóa đơn đã lập sai', basis: 'Điều 10 TT91' },
    { code: 14, kind: 'REPLACEMENT', name: 'Thay thế hóa đơn điện tử đã lập sai là hóa đơn điện tử từ máy tính tiền', basis: 'Điểm c khoản 1 Điều 10 TT91' },
] as const

/** Mặc định khi không chọn: hóa đơn đã lập sai — trường hợp thường gặp nhất. */
export const DEFAULT_ADJUST_REPLACE_REASON = 13

export function isValidAdjustReplaceReason(code: number, documentType: 'ADJUSTMENT' | 'REPLACEMENT') {
    const reason = ADJUST_REPLACE_REASONS.find((row) => row.code === code)
    return !!reason && (reason.kind === 'BOTH' || reason.kind === documentType)
}
