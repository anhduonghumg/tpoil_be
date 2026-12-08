/**
 * Mẫu "BẢNG KÊ ĐƠN ĐẶT HÀNG" của một khách trong kỳ: mỗi đơn một dòng, dùng để đối chiếu cuối tháng
 * thay vì in từng tờ đơn. Câu chữ lấy theo Mẫu in bán hàng.
 */
import {
    documentHtml,
    escapeHtml,
    headerHtml,
    linesHtml,
    money,
    moneyWords,
    partyBlockHtml,
    type PrintParty,
    qtyText,
    signatureBlockHtml,
    type PrintRenderOptions,
    titleHtml,
    uomLabel,
} from '../print-templates/print-common'
import { fillContent, SALES_PRINT_DEFINITIONS, type SalesPrintContent, vnDateShort, vnDateWords } from '../print-templates/sales-print-template.definitions'

export type OrderListRow = {
    orderDate: Date
    orderNo: string
    /** Nhãn loại đơn: Lẻ, Lẻ theo cước, Lô xuất ngay, Lô theo tiến độ. */
    kindLabel: string
    approved: boolean
    lines: Array<{ productName: string; uom: string; qty: number }>
    /** Thành tiền đã làm tròn đồng, đúng con số trên tờ đơn. */
    totalAmount: number
}

export type OrderListData = {
    periodFrom: Date
    periodTo: Date
    documentDate: Date
    seller: PrintParty
    buyer: PrintParty
    rows: OrderListRow[]
}

const sumByUom = (lines: OrderListRow['lines']) => {
    const totals = new Map<string, number>()
    for (const line of lines) totals.set(uomLabel(line.uom), (totals.get(uomLabel(line.uom)) ?? 0) + line.qty)
    return totals
}
/** Cùng một đơn vị thì chỉ in số (đơn vị ở tiêu đề cột); nhiều đơn vị thì ghi kèm, không cộng lẫn. */
const qtyCell = (lines: OrderListRow['lines'], single: boolean) =>
    [...sumByUom(lines)].map(([uom, qty]) => (single ? qtyText(qty) : `${qtyText(qty)} ${escapeHtml(uom)}`)).join('<br/>')

export function renderOrderListHtml(data: OrderListData, template?: SalesPrintContent, options: PrintRenderOptions = {}) {
    const allLines = data.rows.flatMap((row) => row.lines)
    const uoms = [...sumByUom(allLines).keys()]
    const single = uoms.length <= 1
    const uomSuffix = single && uoms[0] ? ` (${escapeHtml(uoms[0])})` : ''
    const total = data.rows.reduce((sum, row) => sum + row.totalAmount, 0)
    const content = fillContent(template ?? SALES_PRINT_DEFINITIONS.ORDER_LIST.defaults, {
        ben_ban: data.seller.name.toUpperCase(),
        ben_mua: data.buyer.name.toUpperCase(),
        tu_ngay: vnDateWords(data.periodFrom),
        den_ngay: vnDateWords(data.periodTo),
        ngay_lap: vnDateWords(data.documentDate),
        so_don: String(data.rows.length),
        tong_tien: money(total),
        bang_chu: moneyWords(total),
    })

    const rows = data.rows
        .map(
            (row, index) => `<tr>
        <td class="c">${index + 1}</td><td class="c">${vnDateShort(row.orderDate)}</td>
        <td>${escapeHtml(row.orderNo)}${row.approved ? '' : ' <i>(chưa duyệt)</i>'}</td><td>${escapeHtml(row.kindLabel)}</td>
        <td>${[...new Set(row.lines.map((line) => line.productName))].map(escapeHtml).join(', ')}</td>
        <td class="r">${qtyCell(row.lines, single)}</td><td class="r">${money(row.totalAmount)}</td></tr>`,
        )
        .join('')
    const products = new Map<string, OrderListRow['lines']>()
    for (const line of allLines) products.set(line.productName, [...(products.get(line.productName) ?? []), line])
    const productRows = [...products]
        .sort(([left], [right]) => left.localeCompare(right, 'vi'))
        .map(([name, lines], index) => `<tr><td class="c">${index + 1}</td><td>${escapeHtml(name)}</td><td class="r">${qtyCell(lines, single)}</td></tr>`)
        .join('')

    const body = `
  ${headerHtml({ company: data.seller.name })}
  <div class="doc-title">${titleHtml(content.title)}</div>
  ${content.subtitle ? `<div class="doc-subtitle">${titleHtml(content.subtitle)}</div>` : ''}
  ${linesHtml(content.bases)}
  ${partyBlockHtml('BÊN BÁN (BÊN A)', data.seller)}
  ${partyBlockHtml('BÊN MUA (BÊN B)', data.buyer)}
  ${linesHtml(content.intro)}
  <table class="grid order-list">
    <colgroup><col style="width:5.5%"><col style="width:11%"><col style="width:27%"><col style="width:13%"><col><col style="width:11%"><col style="width:14.5%"></colgroup>
    <thead><tr><th class="nowrap">STT</th><th>Ngày</th><th>Số đơn</th><th>Loại đơn</th><th>Mặt hàng</th><th>Số lượng${uomSuffix}</th><th>Thành tiền</th></tr></thead>
    <tbody>${rows}<tr class="total-row"><td class="c" colspan="5">Tổng cộng ${data.rows.length} đơn</td><td class="r">${qtyCell(allLines, single)}</td><td class="r">${money(total)}</td></tr></tbody>
  </table>
  <p class="section"><b>Tổng hợp theo mặt hàng</b></p>
  <table class="grid" style="width:60%">
    <colgroup><col style="width:12%"><col><col style="width:30%"></colgroup>
    <thead><tr><th class="nowrap">STT</th><th>Mặt hàng</th><th>Số lượng${uomSuffix}</th></tr></thead>
    <tbody>${productRows}</tbody>
  </table>
  <div class="section">${linesHtml(content.clauses)}</div>
  ${signatureBlockHtml(content, options)}`

    return documentHtml('Bảng kê đơn đặt hàng', body, `table.order-list { font-size: 12px; } table.order-list th, table.order-list td { padding: 4px 5px; }`)
}
