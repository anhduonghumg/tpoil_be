/**
 * Mẫu "BẢNG KÊ CHI TIẾT GIAO NHẬN HÀNG KIÊM ĐỐI CHIẾU HÀNG GỬI" theo tháng, đúng bố cục mẫu giấy
 * phòng kinh doanh đang dùng: phần I tổng hợp hàng gửi theo chủng loại (chỉ khi khách có hàng gửi), phần II kê
 * từng chuyến giao trong tháng — giao đơn lẻ lẫn rút hàng lô. Khách chỉ mua lẻ: chỉ còn phần kê chuyến (đánh số I).
 * Câu chữ (tiêu đề, căn cứ, câu kết, ô ký) lấy theo Mẫu in bán hàng.
 */
import {
    documentHtml,
    escapeHtml,
    headerHtml,
    linesHtml,
    partyBlockHtml,
    type PrintParty,
    qtyText,
    signatureBlockHtml,
    type PrintRenderOptions,
    titleHtml,
} from '../print-templates/print-common'
import {
    fillContent,
    SALES_PRINT_DEFINITIONS,
    type SalesPrintContent,
    vnDateShort,
    vnDateWords,
} from '../print-templates/sales-print-template.definitions'

export type ConsignmentParty = PrintParty

export type ConsignmentSummaryRow = {
    productName: string
    openingQty: number
    purchasedQty: number
    deliveredQty: number
    closingQty: number
}

export type ConsignmentDeliveryRow = {
    date: Date
    vehiclePlate: string
    driverName: string
    warehouseName: string
    productName: string
    qty: number
    /** Số đơn của chuyến: đơn lẻ được giao, hoặc đơn lô được rút. */
    orderNo: string
}

export type ConsignmentStatementData = {
    year: number
    month: number
    periodFrom: Date
    periodTo: Date
    partyA: ConsignmentParty
    partyB: ConsignmentParty
    summary: ConsignmentSummaryRow[]
    deliveries: ConsignmentDeliveryRow[]
    /** Khách có hàng gửi trong kỳ (tồn đầu, mua lô hoặc rút khác 0) — không thì bỏ phần đối chiếu hàng gửi. */
    hasConsignment: boolean
}

const qty = (value: number) => qtyText(Math.round(value))

export function renderConsignmentStatementHtml(data: ConsignmentStatementData, template?: SalesPrintContent, options: PrintRenderOptions = {}) {
    const mm = String(data.month).padStart(2, '0')
    const { partyA: a, partyB: b } = data
    const content = fillContent(template ?? SALES_PRINT_DEFINITIONS.CONSIGNMENT_STATEMENT.defaults, {
        ben_ban: a.name.toUpperCase(),
        ben_mua: b.name.toUpperCase(),
        thang: mm,
        nam: String(data.year),
        tu_ngay: vnDateWords(data.periodFrom),
        den_ngay: vnDateWords(data.periodTo),
        ngay_lap: vnDateWords(data.periodTo),
    })
    const total = (pick: (row: ConsignmentSummaryRow) => number) => data.summary.reduce((sum, row) => sum + pick(row), 0)
    const deliveredTotal = data.deliveries.reduce((sum, row) => sum + row.qty, 0)

    const summaryRows = data.summary
        .map(
            (row, index) => `<tr>
        <td class="c">${index + 1}</td><td>${escapeHtml(row.productName)}</td>
        <td class="r">${qty(row.openingQty)}</td><td class="r">${qty(row.purchasedQty)}</td>
        <td class="r">${qty(row.deliveredQty)}</td><td class="r">${qty(row.closingQty)}</td></tr>`,
        )
        .join('')

    const deliveryRows = data.deliveries.length
        ? data.deliveries
              .map(
                  (row) => `<tr>
        <td class="c nowrap">${vnDateShort(row.date)}</td><td class="c" style="font-size:11px;word-break:break-all">${escapeHtml(row.orderNo)}</td><td class="c">${escapeHtml(row.vehiclePlate)}</td>
        <td>${escapeHtml(row.driverName)}</td><td>${escapeHtml(row.warehouseName)}</td>
        <td>${escapeHtml(row.productName)}</td><td class="r">${qty(row.qty)}</td></tr>`,
              )
              .join('')
        : `<tr><td colspan="7" class="c muted">Không có chuyến giao hàng trong kỳ</td></tr>`

    // Dòng tổng để trong tbody, không dùng tfoot: Chrome in lặp tfoot ở cuối mọi trang.
    const summaryTotal = `<tr class="total-row"><td class="c" colspan="2">Tổng cộng</td>
        <td class="r">${qty(total((r) => r.openingQty))}</td><td class="r">${qty(total((r) => r.purchasedQty))}</td>
        <td class="r">${qty(total((r) => r.deliveredQty))}</td><td class="r">${qty(total((r) => r.closingQty))}</td></tr>`
    const deliveryTotal = data.deliveries.length
        ? `<tr class="total-row"><td class="c" colspan="6">Tổng cộng</td><td class="r">${qty(deliveredTotal)}</td></tr>`
        : ''

    const body = `
  ${headerHtml(null)}
  <div class="doc-title">${titleHtml(content.title)}</div>
  ${content.subtitle ? `<div class="doc-subtitle">${titleHtml(content.subtitle)}</div>` : ''}
  ${linesHtml(content.bases)}
  ${partyBlockHtml('ĐẠI DIỆN BÊN GIAO (BÊN A)', a)}
  ${partyBlockHtml('ĐẠI DIỆN BÊN NHẬN (BÊN B)', b)}
  ${linesHtml(content.intro)}

  ${
      data.hasConsignment
          ? `<p class="section">I. Bên A đồng ý cho bên B gửi hàng với số lượng và chủng loại:</p>
  <table class="grid">
    <colgroup><col style="width:8%"><col><col style="width:15%"><col style="width:18%"><col style="width:18%"><col style="width:17%"></colgroup>
    <thead><tr><th class="nowrap">STT</th><th>Chủng loại</th><th>Tồn đầu kỳ</th><th>Số lượng mua bán</th><th>Số lượng giao nhận</th><th>Số lượng gửi lại</th></tr></thead>
    <tbody>${summaryRows}${summaryTotal}</tbody>
  </table>`
          : ''
  }

  <p class="section">${data.hasConsignment ? 'II' : 'I'}. Bảng kê chi tiết giao nhận hàng</p>
  <table class="grid" style="font-size:12px">
    <colgroup><col style="width:11%"><col style="width:22%"><col style="width:11%"><col><col style="width:12%"><col style="width:16%"><col style="width:10%"></colgroup>
    <thead><tr><th>Ngày</th><th>Số đơn</th><th>Phương tiện</th><th>Lái xe</th><th>Kho nhận hàng</th><th>Chủng loại</th><th>Số lượng</th></tr></thead>
    <tbody>${deliveryRows}${deliveryTotal}</tbody>
  </table>

  <div class="section">${linesHtml(content.clauses)}</div>
  ${signatureBlockHtml(content, options)}`

    return documentHtml(`Bảng kê giao nhận kiêm đối chiếu hàng gửi ${mm}/${data.year}`, body)
}
