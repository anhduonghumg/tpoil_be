import * as ExcelJS from 'exceljs'
import type { DailyStockAlert, DailyStockReport, QtyByProduct } from './daily-stock-report.service'
import { RELEASE_LABEL } from './daily-stock-report.service'

const QTY_FORMAT = '#,##0.###;[Red](#,##0.###);"-"'
const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } }
const RESULT_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } }
const displayDate = (key: string) => `${key.slice(8, 10)}/${key.slice(5, 7)}/${key.slice(0, 4)}`
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

function reportCaption(report: DailyStockReport) {
    const time = new Intl.DateTimeFormat('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit',
    }).format(new Date(report.generatedAt))
    return `${report.isToday ? `Đến ${time} ngày` : 'Đến hết ngày'} ${displayDate(report.dateTo)} · Đơn vị: lít thực tế`
}

function prepareSheet(workbook: ExcelJS.Workbook, name: string, heading: string, report: DailyStockReport, headers: string[], widths: number[]) {
    const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 4 }], pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } })
    sheet.columns = widths.map((width) => ({ width }))
    sheet.properties.defaultRowHeight = 22
    sheet.getRow(1).getCell(1).value = heading
    sheet.getRow(1).font = { name: 'Arial', size: 14, bold: true }
    sheet.getRow(2).getCell(1).value = reportCaption(report)
    sheet.getRow(2).font = { name: 'Arial', size: 10, italic: true }
    const header = sheet.getRow(4)
    header.values = headers
    header.font = { name: 'Arial', size: 11, bold: true }
    header.fill = HEADER_FILL
    header.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
    header.height = 28
    sheet.pageSetup.printTitlesRow = '1:4'
    return sheet
}

function quantityRow(sheet: ExcelJS.Worksheet, values: (string | number)[], bold = false) {
    const row = sheet.addRow(values)
    row.font = { name: 'Arial', size: 11, bold }
    row.alignment = { vertical: 'middle' }
    values.forEach((value, index) => {
        if (typeof value === 'number') {
            row.getCell(index + 1).numFmt = QTY_FORMAT
            row.getCell(index + 1).alignment = { horizontal: 'right', vertical: 'middle' }
        }
    })
    if (bold) row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F7FA' } }
    return row
}

function attention(alert: DailyStockAlert): string | null {
    switch (alert.type) {
        case 'NEGATIVE_STOCK':
            return alert.closingQty < 0 ? `${alert.product.code}: tồn âm tại ${alert.warehouse.name} (${alert.supplier?.code ?? 'chưa rõ NCC'}).` : null
        case 'CONSIGNMENT_SHORTAGE':
            return `${alert.product.code}: thiếu ${alert.shortageQty.toLocaleString('vi-VN')} lít ${RELEASE_LABEL[alert.releaseCode]} trả khách.`
        case 'NEGATIVE_CONSIGNMENT':
            return `${alert.customer.code} / ${alert.product.code}: khách rút quá lượng mua, cần đối soát.`
        case 'UNCLASSIFIED_RELEASE':
            return `${alert.product.code} tại ${alert.warehouse.name}: có hàng chưa rõ mã TP/NCC.`
        case 'UNKNOWN_SUPPLIER':
            return `${alert.product.code} tại ${alert.warehouse.name}: có hàng chưa gắn nhà cung cấp.`
    }
}

/** Đối chiếu từng mặt hàng để sai lệch giữa các mặt hàng không bù trừ nhau. */
function verifyTotals(report: DailyStockReport) {
    const totalOf = (rows: { closing: QtyByProduct }[], id: string) => sum(rows.map((row) => row.closing[id] ?? 0))
    const ids = new Set([
        ...report.products.map((product) => product.id),
        ...Object.keys(report.stock.total), ...Object.keys(report.consignment.total),
        ...report.stock.rows.flatMap((row) => Object.keys(row.closing)),
        ...report.consignment.customers.flatMap((row) => Object.keys(row.closing)),
    ])
    for (const id of ids) {
        const overview = report.overview.find((row) => row.productId === id)
        const stock = report.stock.total[id] ?? 0
        const customers = report.consignment.total[id] ?? 0
        const differences = [
            totalOf(report.stock.rows, id) - stock,
            totalOf(report.consignment.rows, id) - customers,
            totalOf(report.consignment.customers, id) - customers,
            (overview?.stockQty ?? 0) - stock,
            (overview?.consignedQty ?? 0) - customers,
            (overview?.remainingQty ?? 0) - (stock - customers),
        ]
        if (differences.some((difference) => !Number.isFinite(difference) || Math.abs(difference) > 0.001001)) {
            throw new Error('DAILY_STOCK_REPORT_TOTAL_MISMATCH')
        }
    }
}

/** Hai sheet cùng số liệu với màn hình: tổng của khách/của mình và số dư từng khách. */
export async function renderDailyStockReportWorkbook(report: DailyStockReport): Promise<Buffer> {
    verifyTotals(report)
    const workbook = new ExcelJS.Workbook()
    workbook.creator = 'TPOIL'
    workbook.created = new Date(report.generatedAt)
    const summary = prepareSheet(workbook, 'TONG HOP', 'BÁO CÁO TỒN KHO HẰNG NGÀY', report,
        ['Mặt hàng', 'Tổng tại kho', 'Của khách', 'Của mình'], [32, 22, 22, 22])
    for (const product of report.products) {
        const item = report.overview.find((row) => row.productId === product.id)
        if (!item) continue
        const row = quantityRow(summary, [product.shortName, item.stockQty, item.consignedQty, item.remainingQty])
        row.getCell(3).font = { name: 'Arial', size: 11, bold: true }
        row.getCell(4).font = { name: 'Arial', size: 11, bold: true }
        row.getCell(4).fill = RESULT_FILL
    }
    summary.autoFilter = { from: { row: 4, column: 1 }, to: { row: summary.rowCount, column: 4 } }
    quantityRow(summary, ['Tổng cộng',
        sum(report.overview.map((row) => row.stockQty)),
        sum(report.overview.map((row) => row.consignedQty)),
        sum(report.overview.map((row) => row.remainingQty)),
    ], true)
    summary.addRow([])
    summary.addRow(['Của mình = Tổng tại kho − Của khách.'])
    const notes = [...new Set(report.alerts.map(attention).filter((text): text is string => text !== null))]
    for (const note of notes) {
        const row = summary.addRow([note])
        summary.mergeCells(row.number, 1, row.number, 4)
        row.alignment = { wrapText: true, vertical: 'middle' }
        row.font = { name: 'Arial', size: 10, color: { argb: 'FFAD4E00' } }
        row.height = Math.max(24, Math.ceil(note.length / 95) * 16)
    }

    const customers = prepareSheet(workbook, 'KHACH CON HANG', 'KHÁCH CÒN HÀNG CHƯA RÚT', report,
        ['Mã khách', 'Tên khách hàng', ...report.products.map((product) => product.shortName)],
        [20, 42, ...report.products.map(() => 20)])
    for (const item of report.consignment.customers) {
        const row = quantityRow(customers, [item.customer.code, item.customer.name,
            ...report.products.map((product) => item.closing[product.id] ?? 0)])
        row.getCell(2).alignment = { wrapText: true, vertical: 'middle' }
        row.height = Math.max(22, Math.ceil(item.customer.name.length / 38) * 16)
    }
    customers.autoFilter = { from: { row: 4, column: 1 }, to: { row: customers.rowCount, column: report.products.length + 2 } }
    quantityRow(customers, ['Tổng của khách', '', ...report.products.map((product) => report.consignment.total[product.id] ?? 0)], true)
    return Buffer.from(await workbook.xlsx.writeBuffer())
}
