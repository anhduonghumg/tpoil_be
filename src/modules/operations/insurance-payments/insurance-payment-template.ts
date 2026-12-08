/**
 * Mẫu phiếu đề nghị thanh toán phí bảo hiểm hàng hóa (chép từ sheet "BH" của "File Đề nghị tt.xlsx").
 *
 * Mẫu lưu ở PaymentRequestPrintTemplate (code CARGO_INSURANCE), câu chữ có chỗ điền {…}. Khi lập
 * đề nghị, mẫu được điền số liệu của dòng bảo hiểm thành PaymentPrintContent; người lập sửa tiếp
 * riêng cho phiếu đó và bản đã sửa lưu ở GeneralPaymentRequest.printContent để in lại y như cũ.
 */
export const CARGO_INSURANCE_TEMPLATE_CODE = 'CARGO_INSURANCE'
export const INSURANCE_PAYMENT_SOURCE = 'SHIP_CHARTER_INSURANCE'

export type PaymentPrintSigner = { title: string; name: string }

export type PaymentPrintTemplateContent = {
    title: string
    place: string
    recipients: string[]
    summary: string
    lineContent: string
    lineNote: string
    commitment: string
    signers: PaymentPrintSigner[]
}

export type PaymentPrintLine = {
    content: string
    qty: number | null
    unitPrice: number | null
    amount: number
    vatAmount: number
    total: number
    note: string
}

export type PaymentPrintContent = {
    title: string
    place: string
    recipients: string[]
    summary: string
    lines: PaymentPrintLine[]
    commitment: string
    signers: PaymentPrintSigner[]
}

export const DEFAULT_CARGO_INSURANCE_TEMPLATE: PaymentPrintTemplateContent = {
    title: 'PHIẾU ĐỀ NGHỊ THANH TOÁN',
    place: 'Thanh Hoá',
    recipients: ['- Ban Giám đốc', '- Các phòng ban liên quan'],
    summary: 'Thanh toán phí bảo hiểm hàng hoá chuyến tàu mua {hang_hoa}',
    lineContent: 'Thanh toán phí bảo hiểm hàng hoá chuyến tàu {hang_hoa} - phương tiện chở hàng : {tau}',
    lineNote: '{ma_term}',
    commitment: 'Tôi xin cam đoan chịu hoàn toàn trách nhiệm trước công ty và pháp luật về nội dung kê khai nêu trên',
    signers: [
        { title: 'Người đề nghị', name: '{nguoi_de_nghi}' },
        { title: 'Kế toán phụ trách', name: 'Hoàng Thị Hồng' },
        { title: 'Kế toán trưởng', name: 'Đào Thị Thơ' },
        { title: 'P. Giám đốc', name: '' },
    ],
}

/** Chỗ điền dùng được trong mẫu, kèm giải thích để hiện ở màn sửa mẫu. */
export const INSURANCE_TEMPLATE_VARIABLES: Array<{ key: string; label: string }> = [
    { key: 'hang_hoa', label: 'Tên hàng của chuyến' },
    { key: 'tau', label: 'Tên tàu' },
    { key: 'ma_term', label: 'Mã đơn TERM' },
    { key: 'don_thue_tau', label: 'Mã đơn thuê tàu' },
    { key: 'so_don_bh', label: 'Số đơn bảo hiểm' },
    { key: 'ngay_don_bh', label: 'Ngày đơn bảo hiểm' },
    { key: 'cong_ty_bh', label: 'Tên công ty bảo hiểm' },
    { key: 'tuyen', label: 'Cảng xếp → cảng dỡ' },
    { key: 'nguoi_de_nghi', label: 'Người đề nghị' },
]

const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback)

/** Đọc mẫu lưu trong DB; thiếu trường nào thì lấy của mẫu mặc định. */
export function normalizeTemplate(raw: unknown): PaymentPrintTemplateContent {
    const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const d = DEFAULT_CARGO_INSURANCE_TEMPLATE
    const signers = Array.isArray(value.signers)
        ? value.signers
              .map((s) => (s && typeof s === 'object' ? (s as Record<string, unknown>) : {}))
              .map((s) => ({ title: str(s.title), name: str(s.name) }))
              .filter((s) => s.title.trim())
        : d.signers
    return {
        title: str(value.title, d.title),
        place: str(value.place, d.place),
        recipients: Array.isArray(value.recipients) ? value.recipients.map((r) => str(r)).filter((r) => r.trim()) : d.recipients,
        summary: str(value.summary, d.summary),
        lineContent: str(value.lineContent, d.lineContent),
        lineNote: str(value.lineNote, d.lineNote),
        commitment: str(value.commitment, d.commitment),
        signers: signers.length ? signers : d.signers,
    }
}

export function fillTemplate(text: string, vars: Record<string, string>) {
    return text.replace(/\{([a-z0-9_]+)\}/g, (hole, key: string) => (key in vars ? vars[key] : hole))
}

const num = (value: unknown) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
}

/** Bản in đã điền, kiểm lại số: tổng từng dòng = thành tiền + thuế. */
export function normalizePrintContent(raw: unknown, fallback: PaymentPrintContent): PaymentPrintContent {
    const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const lines = Array.isArray(value.lines)
        ? value.lines
              .map((l) => (l && typeof l === 'object' ? (l as Record<string, unknown>) : {}))
              .map((l) => {
                  const amount = Math.round(num(l.amount))
                  const vatAmount = Math.round(num(l.vatAmount))
                  return {
                      content: str(l.content).trim(),
                      qty: l.qty === null || l.qty === undefined || l.qty === '' ? null : num(l.qty),
                      unitPrice: l.unitPrice === null || l.unitPrice === undefined || l.unitPrice === '' ? null : num(l.unitPrice),
                      amount,
                      vatAmount,
                      total: amount + vatAmount,
                      note: str(l.note).trim(),
                  }
              })
              .filter((l) => l.content || l.total)
        : fallback.lines
    const signers = Array.isArray(value.signers)
        ? value.signers
              .map((s) => (s && typeof s === 'object' ? (s as Record<string, unknown>) : {}))
              .map((s) => ({ title: str(s.title).trim(), name: str(s.name).trim() }))
              .filter((s) => s.title)
        : fallback.signers
    return {
        title: str(value.title, fallback.title).trim() || fallback.title,
        place: str(value.place, fallback.place).trim(),
        recipients: Array.isArray(value.recipients) ? value.recipients.map((r) => str(r).trim()).filter(Boolean) : fallback.recipients,
        summary: str(value.summary, fallback.summary).trim(),
        lines: lines.length ? lines : fallback.lines,
        commitment: str(value.commitment, fallback.commitment).trim(),
        signers: signers.length ? signers : fallback.signers,
    }
}

export const printTotal = (content: PaymentPrintContent) => content.lines.reduce((sum, line) => sum + line.total, 0)
