import {
    discountText,
    documentHtml,
    escapeHtml,
    headerHtml,
    linesHtml,
    money,
    qtyText,
    signatureBlockHtml,
    type PrintRenderOptions,
    titleHtml,
    uomLabel,
} from '../print-templates/print-common'
import {
    fillContent,
    SALES_PRINT_DEFINITIONS,
    type SalesPrintContent,
    type SalesPrintKind,
    vnDateWords,
    vnDateWordsCapital,
} from '../print-templates/sales-print-template.definitions'
import { SalesOrderPrintData, SalesOrderPrintLine, SalesOrderPrintVariant } from './sales-order-print.types'

export const ORDER_VARIANT_KIND: Record<SalesOrderPrintVariant, SalesPrintKind> = {
    RETAIL: 'RETAIL_ORDER',
    RETAIL_FREIGHT: 'RETAIL_FREIGHT_ORDER',
    LOT: 'LOT_ORDER',
    LOT_BY_PROGRESS: 'LOT_PROGRESS_ORDER',
}

/** Số liệu của đơn điền vào các chỗ {…} trong câu chữ. */
export function orderPlaceholderValues(data: SalesOrderPrintData): Record<string, string> {
    return {
        ben_ban: data.sellerName,
        ben_mua: data.buyerName,
        so_don: data.orderNo,
        ngay_don: vnDateWords(data.orderDate),
        // Ngày nhận hàng = ngày đơn, ghi "Ngày … tháng … năm …".
        ngay_nhan: vnDateWordsCapital(data.orderDate),
        tong_tien: money(data.totalAmount),
        don_vi_tinh: uomLabel(data.uomText),
        dia_diem_giao: data.deliveryLocation ?? '',
        lai_xe: data.driverNames ?? '',
    }
}

function retailRow(line: SalesOrderPrintLine) {
    return `
      <tr>
        <td class="c">${line.index}</td>
        <td>${escapeHtml(line.productName)}</td>
        <td class="r">${qtyText(line.qty)}</td>
        <td class="r">${money(line.unitPrice)}</td>
        <td class="r">${discountText(line.discountPerUnit)}</td>
        <td class="r">${money(line.lineTotal)}</td>
        <td class="c">${escapeHtml(line.vehiclePlate)}</td>
        <td>${escapeHtml(line.driverName)}</td>
        <td>${escapeHtml(line.warehouseName)}</td>
      </tr>`
}

function lotRow(line: SalesOrderPrintLine) {
    return `
      <tr>
        <td class="c">${line.index}</td>
        <td>${escapeHtml(line.productName)}</td>
        <td class="r">${qtyText(line.qty)}</td>
        <td class="r">${money(line.unitPrice)}</td>
        <td class="r">${discountText(line.discountPerUnit)}</td>
        <td class="r">${money(line.lineTotal)}</td>
        <td class="c">${escapeHtml(line.warehouseName)}</td>
      </tr>`
}

/** Bảng hàng đơn lẻ: 9 cột, gói gọn trong khổ A4 dọc (mẫu giấy cũ bị tràn mép phải). */
function retailTable(data: SalesOrderPrintData) {
    return `
    <p class="uom">Đơn vị tính: ${escapeHtml(uomLabel(data.uomText))}</p>
    <table class="grid retail">
      <colgroup>
        <col style="width:4.5%"><col style="width:15%"><col style="width:9%"><col style="width:9.5%"><col style="width:11%">
        <col style="width:13%"><col style="width:11.5%"><col style="width:13%"><col style="width:13.5%">
      </colgroup>
      <thead>
        <tr><th>STT</th><th>Mặt hàng</th><th>Số lượng</th><th>Giá bán</th><th>Chiết khấu</th><th>Thành tiền</th><th>Phương tiện</th><th>Điều khiển</th><th>Kho nhận</th></tr>
      </thead>
      <tbody>
        ${data.lines.map(retailRow).join('')}
        <tr><td colspan="9" class="r"><b>Tổng tiền: ${money(data.totalAmount)}</b></td></tr>
      </tbody>
    </table>`
}

function lotTable(data: SalesOrderPrintData) {
    return `
    <table class="grid">
      <colgroup>
        <col style="width:7%"><col style="width:21%"><col style="width:13%"><col style="width:12%"><col style="width:13%"><col style="width:18%"><col style="width:16%">
      </colgroup>
      <thead>
        <tr><th>STT</th><th>Mặt hàng</th><th>Số lượng (${escapeHtml(uomLabel(data.uomText))})</th><th>Giá bán lẻ</th><th>Chiết khấu</th><th>Thành tiền</th><th>Kho giao nhận</th></tr>
      </thead>
      <tbody>
        ${data.lines.map(lotRow).join('')}
        <tr><td colspan="7" class="r"><b>Tổng tiền: ${money(data.totalAmount)}</b></td></tr>
      </tbody>
    </table>`
}

const ORDER_CSS = `
  table.retail { font-size: 11px; }
  table.retail th, table.retail td { padding: 4px 4px; }
`

/** Câu chữ mặc định của mẫu đơn (dùng khi chưa truyền mẫu đã chọn). */
export function defaultOrderContent(variant: SalesOrderPrintVariant): SalesPrintContent {
    return SALES_PRINT_DEFINITIONS[ORDER_VARIANT_KIND[variant]].defaults
}

/**
 * Bản in đơn đặt hàng. `content` là câu chữ của mẫu (chưa điền số liệu); thiếu thì dùng mẫu mặc định.
 */
export function renderSalesOrderPrintHtml(
    data: SalesOrderPrintData,
    template?: SalesPrintContent,
    options: PrintRenderOptions = {},
): string {
    const isLot = data.variant === 'LOT' || data.variant === 'LOT_BY_PROGRESS'
    const content = fillContent(template ?? defaultOrderContent(data.variant), orderPlaceholderValues(data))

    const buyer = isLot
        ? `<p><b>Địa chỉ:</b> ${escapeHtml(data.buyerAddress)}</p><p><b>Mã số thuế:</b> ${escapeHtml(data.buyerTaxCode)}</p>`
        : `<p>Mã số thuế: ${escapeHtml(data.buyerTaxCode)}</p><p>Địa chỉ: ${escapeHtml(data.buyerAddress)}</p>`

    const body = `
  ${headerHtml({ company: data.buyerName, documentNo: data.orderNo })}
  <div class="doc-date">${vnDateWordsCapital(data.orderDate)}</div>
  <div class="doc-title">${titleHtml(content.title)}</div>
  ${content.subtitle ? `<div class="doc-subtitle">${titleHtml(content.subtitle)}</div>` : ''}
  <div class="to-line"><b>Kính gửi: ${escapeHtml(data.sellerName.toUpperCase())}</b></div>
  <p><b>Đơn vị đặt hàng: ${escapeHtml(data.buyerName.toUpperCase())}</b></p>
  ${buyer}
  ${linesHtml(content.bases)}
  ${isLot ? lotTable(data) : retailTable(data)}
  ${linesHtml(content.clauses)}
  ${signatureBlockHtml(content, options)}`

    return documentHtml(data.orderNo, body, ORDER_CSS)
}
