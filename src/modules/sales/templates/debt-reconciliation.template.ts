/**
 * Mẫu "BIÊN BẢN ĐỐI CHIẾU VÀ XÁC NHẬN CÔNG NỢ" phải thu của một khách trong một khoảng ngày.
 * Bảng số liệu cố định (đầu kỳ, phát sinh tăng/giảm, cuối kỳ); câu chữ lấy theo Mẫu in bán hàng.
 */
import {
    documentHtml,
    headerHtml,
    linesHtml,
    money,
    moneyWords,
    partyBlockHtml,
    type PrintParty,
    signatureBlockHtml,
    type PrintRenderOptions,
    titleHtml,
} from '../print-templates/print-common'
import { fillContent, SALES_PRINT_DEFINITIONS, type SalesPrintContent, vnDateWords } from '../print-templates/sales-print-template.definitions'

export type DebtReconciliationData = {
    periodFrom: Date
    periodTo: Date
    /** Ngày lập biên bản. */
    documentDate: Date
    seller: PrintParty
    buyer: PrintParty
    opening: number
    salesIncrease: number
    otherIncrease: number
    collected: number
    otherDecrease: number
}

export const debtClosing = (data: DebtReconciliationData) =>
    data.opening + data.salesIncrease + data.otherIncrease - data.collected - data.otherDecrease

export function renderDebtReconciliationHtml(data: DebtReconciliationData, template?: SalesPrintContent, options: PrintRenderOptions = {}) {
    const closing = debtClosing(data)
    const content = fillContent(template ?? SALES_PRINT_DEFINITIONS.DEBT_RECONCILIATION.defaults, {
        ben_ban: data.seller.name.toUpperCase(),
        ben_mua: data.buyer.name.toUpperCase(),
        tu_ngay: vnDateWords(data.periodFrom),
        den_ngay: vnDateWords(data.periodTo),
        ngay_lap: vnDateWords(data.documentDate),
        cong_no_dau_ky: money(data.opening),
        cong_no_cuoi_ky: money(closing),
        bang_chu: moneyWords(closing),
    })
    const increase = data.salesIncrease + data.otherIncrease
    const decrease = data.collected + data.otherDecrease
    const row = (no: string, label: string, value: number, strong = false) =>
        `<tr class="${strong ? 'strong' : ''}"><td class="c">${no}</td><td>${label}</td><td class="r">${money(value)}</td><td></td></tr>`

    const body = `
  ${headerHtml(null)}
  <div class="doc-title">${titleHtml(content.title)}</div>
  ${content.subtitle ? `<div class="doc-subtitle">${titleHtml(content.subtitle)}</div>` : ''}
  ${linesHtml(content.bases)}
  ${partyBlockHtml('BÊN BÁN', data.seller, 'tax-first')}
  ${partyBlockHtml('BÊN MUA', data.buyer, 'tax-first')}
  ${linesHtml(content.intro)}
  <p class="section"><b>1. Đối chiếu công nợ</b></p>
  <table class="grid debt">
    <colgroup><col style="width:7%"><col><col style="width:24%"><col style="width:18%"></colgroup>
    <thead><tr><th>STT</th><th>Nội dung</th><th>Số tiền (đồng)</th><th>Ghi chú</th></tr></thead>
    <tbody>
      ${row('1', 'Công nợ phải thu đầu kỳ', data.opening, true)}
      ${row('2', 'Phát sinh tăng trong kỳ (2 = 2.1 + 2.2)', increase, true)}
      ${row('2.1', 'Phải thu từ bán hàng hóa, dịch vụ trong kỳ', data.salesIncrease)}
      ${row('2.2', 'Phải thu khác', data.otherIncrease)}
      ${row('3', 'Phát sinh giảm trong kỳ (3 = 3.1 + 3.2)', decrease, true)}
      ${row('3.1', 'Thu tiền từ bán hàng hóa dịch vụ trong kỳ', data.collected)}
      ${row('3.2', 'Giảm khác', data.otherDecrease)}
      ${row('4', 'Công nợ phải thu cuối kỳ (4 = 1 + 2 - 3)', closing, true)}
    </tbody>
  </table>
  <div class="section">${linesHtml(content.clauses)}</div>
  ${signatureBlockHtml(content, options)}`

    return documentHtml('Biên bản đối chiếu công nợ', body, `table.debt tr.strong td { font-weight: bold; } table.debt td { padding: 4px 6px; }`)
}
