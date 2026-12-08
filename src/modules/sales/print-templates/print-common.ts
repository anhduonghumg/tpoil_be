/** Phần HTML dùng chung cho mọi mẫu in bán hàng: đầu trang, dòng câu chữ, khối các bên, ô ký. */

import { PRICE_DOC_COMPANY } from 'src/modules/price-bulletins/templates/company-profile'

import { amountInWords } from 'src/infra/misa/amount-in-words'
import { SIGNATURE_SLOT_CSS, signatureSlots } from 'src/modules/document-signing/signature-slot'
import type { SalesPrintContent } from './sales-print-template.definitions'

/** `signature`: dựng bản để ký số — có ô ký của công ty và ô ký trống cho khách. Bản in thường không có. */
export type PrintRenderOptions = { signature?: boolean }

export const escapeHtml = (value: unknown) =>
    String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

export const money = (value: number) => new Intl.NumberFormat('vi-VN').format(Math.round(value || 0))

export const qtyText = (value: number) => new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 3 }).format(value || 0)

/** Chiết khấu in tới 4 số lẻ như đơn giấy (850,0000). */
export const discountText = (value: number) =>
    new Intl.NumberFormat('vi-VN', { minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(value || 0)

/** "Bằng chữ" như mẫu giấy: chữ thường ("năm trăm nghìn đồng"), số 0 đọc là "không". */
export function moneyWords(value: number) {
    const rounded = Math.round(value)
    if (!rounded) return 'không'
    const text = amountInWords(Math.abs(rounded))
    const lower = text.charAt(0).toLowerCase() + text.slice(1)
    return rounded < 0 ? `âm ${lower}` : lower
}

/** Danh mục hàng lưu mã đơn vị "LITER"; bản in ghi "lít". Đổi lúc in để dữ liệu ký số giữ nguyên. */
export const uomLabel = (uom: string) => (/^(liter|litre|l)$/i.test(uom.trim()) ? 'lít' : uom)

export const dotted = (value: string | null | undefined, width = 38) => (value?.trim() ? escapeHtml(value) : '.'.repeat(width))

/** Một đoạn câu chữ: thoát HTML, **đậm**, [ ] thành ô vuông, xuống dòng giữ nguyên. */
function inline(text: string) {
    return escapeHtml(text)
        .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
        .replace(/\[ \]/g, '<span class="box"></span>')
        .replace(/\n/g, '<br/>')
}

/**
 * Một dòng câu chữ của mẫu. 3 dấu cách trở lên ở giữa dòng: chia hai cột (cột phải bắt đầu ở nửa trang),
 * như dòng "Thời gian thanh toán:   [ ] Thanh toán cùng ngày…" của đơn lô.
 */
export function lineHtml(line: string, className = '') {
    const parts = line.trimEnd().split(/\s{3,}/)
    if (parts.length >= 2) {
        const [left, ...rest] = parts
        return `<div class="split ${className}"><div>${inline(left)}</div><div>${inline(rest.join(' '))}</div></div>`
    }
    return `<p class="${className}">${inline(line.trim())}</p>`
}

export const linesHtml = (lines: string[], className = '') => lines.map((line) => lineHtml(line, className)).join('')

export const titleHtml = (title: string) => inline(title)

export type PrintParty = {
    name: string
    address: string
    taxCode: string
    representativeName: string
    representativeTitle: string
}

/**
 * Bên mình trên mọi chứng từ bán hàng. Lấy theo hồ sơ công ty, không lấy Party của pháp nhân:
 * Party đó là mã nội bộ "TPOIL" (seed luôn đặt lại), không có tên đầy đủ, mã số thuế, địa chỉ.
 */
export const companyParty = (): PrintParty => ({
    name: PRICE_DOC_COMPANY.name,
    address: PRICE_DOC_COMPANY.fullAddress,
    taxCode: PRICE_DOC_COMPANY.taxCode,
    representativeName: '',
    representativeTitle: '',
})

/** Khối thông tin một bên (biên bản, bảng kê). `order`: thứ tự dòng địa chỉ / MST theo mẫu giấy. */
export function partyBlockHtml(label: string, party: PrintParty, order: 'address-first' | 'tax-first' = 'address-first') {
    const address = `<p>Địa chỉ: ${escapeHtml(party.address)}</p>`
    const tax = `<p>Mã số thuế: ${escapeHtml(party.taxCode)}</p>`
    const representative = party.representativeName.trim()
        ? escapeHtml(party.representativeName)
        : `Ông/Bà ${dotted('')}`
    return `
  <p class="party"><b>${escapeHtml(label)}: ${escapeHtml(party.name.toUpperCase())}</b></p>
  ${order === 'address-first' ? address + tax : tax + address}
  <div class="rep"><span>Đại diện: ${representative}</span><span>Chức vụ: ${dotted(party.representativeTitle, 30)}</span></div>`
}

/** `slot`: ô ký số chèn dưới chữ của cột bên mình (VD đơn đặt hàng: bên bán ở cột trái) — chỉ có khi dựng bản để ký. */
export const signaturesHtml = (left: string, right: string, slot: { left?: string; right?: string } = {}) =>
    `<div class="signatures"><div>${inline(left)}${slot.left ?? ''}</div><div>${inline(right)}${slot.right ?? ''}</div></div>`

/** Đầu trang có quốc hiệu bên phải; `left` là tên đơn vị + số chứng từ (có thể trống). */
export function headerHtml(left: { company?: string; documentNo?: string } | null) {
    const nation = `<div class="nation"><b>CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM</b><span>Độc lập - Tự do - Hạnh phúc</span></div>`
    if (!left) return `<div class="header header-right">${nation}</div>`
    return `<div class="header">
    <div class="org">${left.company ? `<b>${escapeHtml(left.company.toUpperCase())}</b>` : ''}${left.documentNo ? `<div>Số: ${escapeHtml(left.documentNo)}</div>` : ''}</div>
    ${nation}
  </div>`
}

export const BASE_CSS = `
  @page { size: A4; margin: 14mm 12mm; }
  * { box-sizing: border-box; }
  body { font-family: "Times New Roman", serif; font-size: 13px; color: #000; margin: 0; }
  /* Chỉ khi xem trước trên màn hình: bản in đã có lề trang. */
  @media screen { body { padding: 16px; } }
  p { margin: 5px 0; line-height: 1.4; }
  b { font-weight: bold; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
  .header-right { justify-content: flex-end; }
  .org { width: 48%; }
  .nation { text-align: center; }
  .nation b { display: block; }
  .nation span { display: inline-block; font-weight: bold; border-bottom: 1px solid #000; padding-bottom: 1px; }
  .doc-date { text-align: right; font-style: italic; margin: 12px 0 4px; }
  .doc-title { text-align: center; font-size: 19px; font-weight: bold; margin: 14px 0 4px; line-height: 1.3; }
  .doc-subtitle { text-align: center; font-style: italic; margin-bottom: 12px; }
  .to-line { text-align: center; margin: 6px 0 10px; }
  .party { margin-top: 10px; }
  .rep { display: flex; justify-content: space-between; margin: 5px 0; }
  .rep span:last-child { width: 42%; }
  .split { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 5px 0; line-height: 1.4; }
  .box { display: inline-block; width: 12px; height: 12px; border: 1px solid #000; margin-right: 6px; vertical-align: -1px; }
  .uom { text-align: right; font-style: italic; margin: 6px 0 4px; }
  table.grid { width: 100%; border-collapse: collapse; margin-top: 6px; page-break-inside: auto; table-layout: fixed; }
  table.grid tr { page-break-inside: avoid; }
  table.grid th, table.grid td { border: 1px solid #000; padding: 5px 6px; vertical-align: middle; word-wrap: break-word; }
  table.grid th { text-align: center; font-weight: bold; }
  .c { text-align: center; } .r { text-align: right; } .muted { color: #666; }
  .nowrap { white-space: nowrap; }
  table.grid tr.total-row { break-before: avoid; }
  table.grid tr.total-row td { font-weight: bold; background: #f2f2f2; }
  .section { margin-top: 16px; }
  .signatures { display: flex; justify-content: space-around; margin-top: 22px; font-weight: bold; text-align: center; min-height: 110px; }
`

export function documentHtml(title: string, body: string, extraCss = '') {
    return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${BASE_CSS}${SIGNATURE_SLOT_CSS}${extraCss}</style></head><body>${body}</body></html>`
}

/** Khối chữ ký hai bên; bản để ký số thì chèn ô ký theo cột ký của công ty trong mẫu. */
export const signatureBlockHtml = (content: Pick<SalesPrintContent, 'signLeft' | 'signRight' | 'companySignSide'>, options: PrintRenderOptions = {}) =>
    signaturesHtml(content.signLeft, content.signRight, options.signature ? signatureSlots(content.companySignSide ?? 'LEFT') : {})
