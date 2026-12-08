/**
 * Mẫu đơn đặt hàng gửi NCC: cùng khung chung (đầu Thiên Phúc, quốc hiệu, Kính gửi, đơn vị đặt hàng, bảng hàng, tổng,
 * ô ký), mỗi đối tác khác ở tiêu đề, cột bảng, dòng căn cứ, câu mở đầu, điều khoản và ô ký.
 * Chỗ điền tự động trong câu chữ viết dạng {ten_cho_dien}; lập đơn thì thay bằng số liệu của đơn.
 */

/** Cột của bảng hàng (sau cột TT). Tên cột in ra lấy theo mẫu; đây là tên gợi ý. */
export const ORDER_TEMPLATE_COLUMNS = {
    product: 'Mặt hàng',
    qty: 'Số Lượng (Lít)',
    retail: 'Giá bán lẻ',
    discount: 'Chiết khấu',
    unitPrice: 'Giá thanh toán (đồng/lít)',
    amount: 'Thành tiền (VNĐ)',
    warehouse: 'Kho nhận hàng',
    laycan: 'LAYCAN',
    note: 'Ghi chú',
    /** Mẫu theo xe (đơn lô): để trống, điền tay khi xe lấy hàng. */
    vehicle: 'Số xe',
    receiver: 'Người nhận hàng',
    idCard: 'CMND',
} as const

export type OrderTemplateColumnKey = keyof typeof ORDER_TEMPLATE_COLUMNS
export type OrderTemplateColumn = { key: OrderTemplateColumnKey; label: string }

/** Chỗ điền tự động dùng được trong căn cứ / câu mở đầu / điều khoản / ô ký. */
export const ORDER_TEMPLATE_PLACEHOLDERS: Record<string, string> = {
    ncc: 'Tên nhà cung cấp',
    hop_dong: 'Số hợp đồng',
    ngay_hop_dong: 'Ngày ký hợp đồng',
    phu_luc: 'Số phụ lục',
    kho_nhan: 'Kho nhận hàng',
    dia_diem_nhan: 'Địa điểm nhận hàng (của đơn)',
    ngay_nhan: 'Ngày nhận hàng dự kiến',
    nha_may: 'Nhà máy nguồn hàng (NMLD Nghi Sơn / Bình Sơn…)',
    laycan: 'Laycan (nhập khi lập đơn)',
    tau: 'Tên tàu',
    bill: 'Ngày bill',
    thanh_toan: 'Phương thức thanh toán',
    so_luong: 'Tổng số lượng (lít)',
    tong_tien: 'Tổng thành tiền (VNĐ)',
    tong_tien_105: 'Số tiền thanh toán 105% giá trị tạm tính (VNĐ)',
    so_don: 'Số đơn',
    ngay_don: 'Ngày đơn',
}

export type OrderTemplateContent = {
    templateId: string | null
    templateName: string
    title: string
    bases: string[]
    intro: string | null
    columns: OrderTemplateColumn[]
    clauses: string[]
    signLeft: string
    signRight: string
    /** Laycan nhập khi lập đơn (in vào cột LAYCAN nếu mẫu có). */
    laycan?: string | null
}

/** Thay {cho_dien} bằng giá trị; chỗ chưa có số liệu giữ nguyên {…} để người lập thấy và sửa. */
export function fillPlaceholders(text: string, vars: Record<string, string | null | undefined>) {
    return text.replace(/\{([a-z0-9_]+)\}/g, (all, key: string) => {
        const v = vars[key]
        return v === null || v === undefined || v === '' ? all : v
    })
}

export function renderOrderTemplate(
    t: { id: string | null; name: string; title: string; bases: string[]; intro: string | null; columns: OrderTemplateColumn[]; clauses: string[]; signLeft: string; signRight: string },
    vars: Record<string, string | null | undefined>,
): OrderTemplateContent {
    const fill = (s: string) => fillPlaceholders(s, vars)
    return {
        templateId: t.id,
        templateName: t.name,
        title: fill(t.title),
        bases: t.bases.map(fill),
        intro: t.intro ? fill(t.intro) : null,
        columns: t.columns,
        clauses: t.clauses.map(fill),
        signLeft: fill(t.signLeft),
        signRight: fill(t.signRight),
    }
}

/** Mẫu chung khi NCC chưa có mẫu riêng (giống đơn đặt hàng TERM chuẩn trước đây). */
export const DEFAULT_ORDER_TEMPLATE = {
    id: null,
    name: 'Mẫu chung',
    title: 'ĐƠN ĐẶT HÀNG',
    bases: [
        'Căn cứ vào Hợp đồng mua bán xăng dầu số: {hop_dong} ký giữa hai bên.',
        'Căn cứ Phụ lục hợp đồng số {phu_luc};',
        'Đơn vị đặt hàng: Công ty TNHH vận tải và TMXD Thiên Phúc',
        'Địa chỉ: Số 09 – Triệu Quốc Đạt – Phường Hạc Thành – Tỉnh Thanh Hóa',
        'Điện thoại: 0373.752971 / Fax: 0373.722038.',
    ],
    intro: '1. Công ty TNHH VT&TMXD Thiên Phúc có nhu cầu đặt hàng với mặt hàng, số lượng như sau:',
    columns: [
        { key: 'product', label: 'Mặt hàng' },
        { key: 'qty', label: 'Số lượng (Lít TT ±5%)' },
        { key: 'unitPrice', label: 'Giá thanh toán tạm tính làm tròn (đồng/lít)' },
        { key: 'amount', label: 'Thành tiền (VNĐ)' },
    ] as OrderTemplateColumn[],
    clauses: [
        '2. Thời gian nhận hàng: dự kiến từ ngày {ngay_nhan}. Địa điểm nhận hàng: {dia_diem_nhan}',
        '3. Phương thức thanh toán: {thanh_toan}.',
        '4. Giá thanh toán trên dựa trên giá nhập tại {nha_may}.',
        '5. Đơn giá thanh toán sẽ điều chỉnh khi có giá chính thức của nhà máy.',
        '6. Đơn giá trên đã bao gồm thuế GTGT, thuế BVMT và quỹ bình ổn.',
    ],
    signLeft: 'XÁC NHẬN CỦA {ncc}',
    signRight: 'CÔNG TY THIÊN PHÚC',
}

/** Câu chữ người lập sửa riêng cho một đơn (không đổi mẫu gốc). */
export type OrderTemplateOverrides = Partial<{ title: string; bases: string[]; intro: string | null; clauses: string[]; signLeft: string; signRight: string }>

/** Điền mẫu bằng số liệu của đơn rồi chồng câu chữ đã sửa (câu sửa vẫn được điền các chỗ {…} còn lại). */
export function resolveTemplateContent(
    t: Parameters<typeof renderOrderTemplate>[0],
    vars: Record<string, string | null | undefined>,
    overrides: OrderTemplateOverrides = {},
    laycan?: string | null,
): OrderTemplateContent {
    const content = renderOrderTemplate(t, vars)
    const fill = (x: string) => fillPlaceholders(x, vars)
    const o = overrides
    return {
        ...content,
        title: o.title?.trim() ? fill(o.title.trim()) : content.title,
        bases: o.bases ? o.bases.filter((x) => x.trim()).map(fill) : content.bases,
        intro: o.intro !== undefined ? (o.intro?.trim() ? fill(o.intro.trim()) : null) : content.intro,
        clauses: o.clauses ? o.clauses.filter((x) => x.trim()).map(fill) : content.clauses,
        signLeft: o.signLeft?.trim() ? fill(o.signLeft.trim()) : content.signLeft,
        signRight: o.signRight?.trim() ? fill(o.signRight.trim()) : content.signRight,
        laycan: laycan?.trim() || null,
    }
}
