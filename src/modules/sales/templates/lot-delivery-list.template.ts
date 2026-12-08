/**
 * Mẫu "BẢNG KÊ CHI TIẾT GIAO NHẬN HÀNG" theo một hóa đơn của đơn lô: kê từng chuyến xe đã giao.
 * Câu chữ lấy theo Mẫu in bán hàng.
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

export type LotDeliveryRow = {
    date: Date
    vehiclePlate: string
    driverName: string
    qty: number
    productName: string
    warehouseName: string
}

export type LotDeliveryListData = {
    invoiceNo: string
    invoiceDate: Date | null
    seller: PrintParty
    buyer: PrintParty
    rows: LotDeliveryRow[]
}

export function renderLotDeliveryListHtml(data: LotDeliveryListData, template?: SalesPrintContent, options: PrintRenderOptions = {}) {
    const total = data.rows.reduce((sum, row) => sum + row.qty, 0)
    const content = fillContent(template ?? SALES_PRINT_DEFINITIONS.LOT_DELIVERY_LIST.defaults, {
        ben_ban: data.seller.name.toUpperCase(),
        ben_mua: data.buyer.name.toUpperCase(),
        so_hoa_don: data.invoiceNo,
        ngay_hoa_don: vnDateWords(data.invoiceDate),
        tong_so_luong: qtyText(total),
    })
    const rows = data.rows.length
        ? data.rows
              .map(
                  (row) => `<tr>
        <td class="c">${vnDateShort(row.date)}</td><td class="c">${escapeHtml(row.vehiclePlate)}</td>
        <td>${escapeHtml(row.driverName)}</td><td class="r">${qtyText(row.qty)}</td>
        <td>${escapeHtml(row.productName)}</td><td>${escapeHtml(row.warehouseName)}</td></tr>`,
              )
              .join('')
        : `<tr><td colspan="6" class="c muted">Chưa có chuyến giao nào theo hóa đơn này</td></tr>`

    // Ô tổng liền với cột Mặt hàng và Kho: chỉ ẩn vạch ngăn (không gộp ô) để số vẫn thẳng cột Số lượng.
    // Dòng tổng để trong tbody, không dùng tfoot: Chrome in lặp tfoot ở cuối mọi trang.
    const totalRow = data.rows.length
        ? `<tr class="total-row"><td class="c" colspan="3">Tổng cộng</td><td class="r merge-right">${qtyText(total)}</td><td colspan="2"></td></tr>`
        : ''

    const body = `
  ${headerHtml({ company: data.seller.name, documentNo: data.invoiceNo })}
  <div class="doc-title">${titleHtml(content.title)}</div>
  ${content.subtitle ? `<div class="doc-subtitle">${titleHtml(content.subtitle)}</div>` : ''}
  ${linesHtml(content.bases)}
  ${partyBlockHtml('ĐẠI DIỆN BÊN GIAO (BÊN A)', data.seller)}
  ${partyBlockHtml('ĐẠI DIỆN BÊN NHẬN (BÊN B)', data.buyer)}
  ${linesHtml(content.intro)}
  <table class="grid">
    <colgroup><col style="width:14%"><col style="width:13%"><col><col style="width:12%"><col style="width:20%"><col style="width:17%"></colgroup>
    <thead><tr><th>Ngày</th><th>BKS</th><th>Lái xe</th><th>Số lượng</th><th>Mặt hàng</th><th>Kho nhận hàng</th></tr></thead>
    <tbody>${rows}${totalRow}</tbody>
  </table>
  <div class="section">${linesHtml(content.clauses)}</div>
  ${signatureBlockHtml(content, options)}`

    return documentHtml(`Bảng kê giao nhận hàng ${data.invoiceNo}`, body, `table.grid tr.total-row td.merge-right { border-right-style: hidden; }`)
}
