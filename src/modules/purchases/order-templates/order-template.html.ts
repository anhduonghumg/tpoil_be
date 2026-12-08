import type { OrderTemplateColumn, OrderTemplateContent } from './order-template.definitions'

/**
 * Trang in đơn đặt hàng theo mẫu của NCC, dựng ở backend để xuất PDF (đơn mua thương mại).
 * Bản sao của frontend `purchase-order-templates/lib/renderOrderTemplate.ts` (bản in đơn TERM / xem trước khi sửa mẫu):
 * sửa bố cục thì sửa cả hai nơi.
 */

export type OrderHtmlLine = {
    productName: string
    qtyLiter?: number | null
    retailPriceVndPerLiter?: number | null
    discountVndPerLiter?: number | null
    unitPriceVndPerLiter?: number | null
    amountVnd?: number | null
    warehouseText?: string | null
}

export type OrderHtmlDoc = {
    documentNo: string
    documentDate?: Date | string | null
    supplierName: string
    deliveryLocation?: string | null
    totalQtyLiter?: number | null
    totalAmountVnd?: number | null
    lines: OrderHtmlLine[]
}

const esc = (v: unknown) =>
    String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')

const money = (v?: number | null, digits = 0) =>
    v === null || v === undefined || Number.isNaN(Number(v))
        ? ''
        : Number(v).toLocaleString('vi-VN', { minimumFractionDigits: digits, maximumFractionDigits: digits })

const cellOf = (col: OrderTemplateColumn, line: OrderHtmlLine, doc: OrderHtmlDoc, laycan?: string | null) => {
    switch (col.key) {
        case 'product':
            return { text: esc(line.productName), cls: '' }
        case 'qty':
            return { text: money(line.qtyLiter), cls: 'right' }
        case 'retail':
            return { text: money(line.retailPriceVndPerLiter), cls: 'right' }
        case 'discount':
            return { text: money(line.discountVndPerLiter, Number.isInteger(Number(line.discountVndPerLiter ?? 0)) ? 0 : 2), cls: 'right' }
        case 'unitPrice': {
            const v = Number(line.unitPriceVndPerLiter ?? 0)
            return { text: money(v, Number.isInteger(v) ? 0 : 2), cls: 'right' }
        }
        case 'amount':
            return { text: money(line.amountVnd), cls: 'right' }
        case 'warehouse':
            return { text: esc(line.warehouseText ?? doc.deliveryLocation ?? ''), cls: 'center' }
        case 'laycan':
            return { text: esc(laycan ?? ''), cls: 'center' }
        default:
            return { text: '', cls: '' }
    }
}

const baseLine = (line: string) => {
    const m = line.match(/^(BÊN [AB]\s*:|Đơn vị đặt hàng\s*:)(.*)$/i)
    return m ? `<p>${esc(m[1])}<b>${esc(m[2])}</b></p>` : `<p>${esc(line)}</p>`
}

export function renderOrderTemplateHtml(doc: OrderHtmlDoc, content: OrderTemplateContent) {
    const cols = content.columns
    const d = doc.documentDate ? new Date(doc.documentDate) : new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const rows = doc.lines
        .map((line, i) => `<tr><td class="center">${i + 1}</td>${cols.map((c) => { const v = cellOf(c, line, doc, content.laycan); return `<td class="${v.cls}">${v.text}</td>` }).join('')}</tr>`)
        .join('')
    const totals = cols
        .map((c, i) => (c.key === 'qty' ? `<td class="right">${money(doc.totalQtyLiter)}</td>` : c.key === 'amount' ? `<td class="right">${money(doc.totalAmountVnd)}</td>` : i === 0 ? '<td class="center">Tổng cộng</td>' : '<td></td>'))
        .join('')
    // Điều khoản có 3 dấu cách trở lên ở giữa: in hai phần trên cùng một dòng (phần sau ở nửa phải, như Excel).
    const clauses = content.clauses
        .map((c) => {
            const parts = c.trim().split(/\s{3,}/)
            if (parts.length === 2) return `<p class="split"><span>${esc(parts[0])}</span><span>${esc(parts[1])}</span></p>`
            return /^\s*\d+\.\d+/.test(c) || /^[-+•]/.test(c.trim()) ? `<p class="sub">${esc(c)}</p>` : `<p>${esc(c)}</p>`
        })
        .join('')
    const sign = (s: string) => esc(s).replace(/\n/g, '<br/>')
    return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(doc.documentNo)}</title><style>
  * { box-sizing: border-box; }
  body { font-family: "Times New Roman", serif; color: #000; margin: 0; font-size: 15px; }
  .top { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; text-align: center; }
  .bold { font-weight: 700; }
  .date { text-align: right; font-style: italic; margin: 20px 40px 20px 0; }
  h1 { text-align: center; margin: 0 0 18px; font-size: 26px; }
  p { margin: 4px 0; line-height: 1.3; }
  p.sub { margin-left: 28px; }
  p.split { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .center { text-align: center; } .right { text-align: right; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0; }
  th, td { border: 1px solid #000; padding: 5px 7px; vertical-align: middle; }
  th { text-align: center; font-weight: 700; }
  .signatures { display: grid; grid-template-columns: 1fr 1fr; gap: 48px; margin-top: 24px; text-align: center; min-height: 120px; }
</style></head><body>
  <div class="top">
    <div><div class="bold">CÔNG TY TNHH VT&amp;TMXD Thiên Phúc</div><div>Số: ${esc(doc.documentNo)}</div></div>
    <div><div class="bold">CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM</div><div class="bold">Độc lập - Tự do - Hạnh phúc</div></div>
  </div>
  <div class="date">Thanh Hóa, ngày ${pad(d.getDate())} tháng ${pad(d.getMonth() + 1)} năm ${d.getFullYear()}</div>
  <h1>${esc(content.title).replace(/\n/g, '<br/>')}</h1>
  <p class="center">Kính gửi: <b>${esc(doc.supplierName)}</b></p>
  ${content.bases.map(baseLine).join('')}
  ${content.intro ? `<p>${esc(content.intro)}</p>` : ''}
  <table>
    <thead><tr><th style="width:34px">TT</th>${cols.map((c) => `<th>${esc(c.label)}</th>`).join('')}</tr></thead>
    <tbody>${rows}<tr class="bold"><td></td>${totals}</tr></tbody>
  </table>
  ${clauses}
  <div class="signatures"><div class="bold">${sign(content.signLeft)}</div><div class="bold">${sign(content.signRight)}</div></div>
</body></html>`
}
