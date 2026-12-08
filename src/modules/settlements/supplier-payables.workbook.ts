import * as ExcelJS from 'exceljs'
import { Prisma } from '@prisma/client'
import type { SupplierPayablesService } from './supplier-payables.service'
import { payablesMoney } from './supplier-payables.logic'

type Report = Awaited<ReturnType<SupplierPayablesService['build']>>
const MONEY_FORMAT = '#,##0.####;[Red](#,##0.####);"-"'
const displayDate = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`
/** Excel has 15 significant digits; retain larger values as exact text. */
const money = (value: string) => new Prisma.Decimal(value).precision() > 15 ? value : Number(value)

function sheet(workbook: ExcelJS.Workbook, name: string, title: string, headers: string[], widths: number[], report: Report) {
    const result = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 5 }], pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:5' } })
    result.columns = widths.map((width) => ({ width }))
    result.mergeCells(1, 1, 1, headers.length)
    result.getCell('A1').value = title
    result.getCell('A1').font = { name: 'Arial', size: 14, bold: true }
    result.mergeCells(2, 1, 2, headers.length)
    result.getCell('A2').value = `Từ ${displayDate(report.dateFrom)} đến ${displayDate(report.dateTo)} · Đơn vị: ${report.currency}`
    result.mergeCells(3, 1, 3, headers.length)
    result.getCell('A3').value = 'Nợ cuối kỳ âm: tiền ứng trước / trả thừa. Số liệu theo ngày ghi nhận; không cộng trùng thanh toán với khớp sao kê.'
    result.getCell('A3').alignment = { wrapText: true }
    result.getRow(3).height = 30
    result.getRow(5).values = headers
    result.getRow(5).height = 32
    result.getRow(5).font = { name: 'Arial', size: 10, bold: true }
    result.getRow(5).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF1FC' } }
    result.getRow(5).alignment = { vertical: 'middle', wrapText: true }
    return result
}

function addRow(target: ExcelJS.Worksheet, values: Array<string | number>, numericColumns: number[], bold = false) {
    const row = target.addRow(values)
    row.font = { name: 'Arial', size: 10, bold }
    row.alignment = { vertical: 'top', wrapText: true }
    for (const column of numericColumns) {
        row.getCell(column).numFmt = MONEY_FORMAT
        row.getCell(column).alignment = { horizontal: 'right', vertical: 'top' }
    }
    row.height = 32
    if (bold) row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F5F8' } }
    return row
}

export async function renderSupplierPayablesWorkbook(report: Report): Promise<Buffer> {
    // Export must receive the entire filtered result, never only the currently displayed page.
    if (report.rows.length !== report.meta.total) throw new Error('SUPPLIER_PAYABLES_EXPORT_INCOMPLETE')
    for (const row of report.rows) {
        if (!payablesMoney(row.opening).plus(row.purchases).minus(row.payments).plus(row.adjustments).equals(row.closing)) throw new Error('SUPPLIER_PAYABLES_TOTAL_MISMATCH')
    }
    for (const field of ['opening', 'purchases', 'payments', 'adjustments', 'closing', 'payable', 'advance'] as const) {
        if (!report.rows.reduce((sum, row) => sum.plus(row[field]), payablesMoney()).equals(report.totals[field])) throw new Error('SUPPLIER_PAYABLES_TOTAL_MISMATCH')
    }
    const workbook = new ExcelJS.Workbook()
    workbook.creator = 'TPOIL'
    workbook.created = new Date(report.generatedAt)
    const summary = sheet(workbook, 'TONG HOP', 'CÔNG NỢ PHẢI TRẢ NHÀ CUNG CẤP',
        ['Mã NCC', 'Nhà cung cấp', 'Pháp nhân', 'Nợ đầu kỳ', 'Mua trong kỳ', 'Đã trả trong kỳ', 'Điều chỉnh ±', 'Nợ cuối kỳ', 'Ghi chú'], [18, 38, 22, 21, 21, 21, 21, 21, 45], report)
    for (const row of report.rows) addRow(summary, [row.supplier.code, row.supplier.name, row.legalEntity.code,
        ...[row.opening, row.purchases, row.payments, row.adjustments, row.closing].map(money),
        [row.provisional ? 'Có phát sinh tạm tính TERM' : '', row.issueCount ? `${row.issueCount} chứng từ cần kiểm tra` : '', new Prisma.Decimal(row.closing).isNegative() ? 'Ứng trước / trả thừa' : ''].filter(Boolean).join(' · '),
    ], [4, 5, 6, 7, 8])
    if (report.rows.length) summary.autoFilter = { from: 'A5', to: `I${summary.rowCount}` }
    addRow(summary, ['Tổng cộng', '', '', ...[report.totals.opening, report.totals.purchases, report.totals.payments, report.totals.adjustments, report.totals.closing].map(money), ''], [4, 5, 6, 7, 8], true)
    summary.addRow([`Còn phải trả: ${report.totals.payable} ${report.currency} · Ứng trước / trả thừa: ${report.totals.advance} ${report.currency}`])
    const detail = sheet(workbook, 'CHI TIET', 'DIỄN BIẾN CÔNG NỢ NHÀ CUNG CẤP',
        ['Ngày', 'Mã NCC', 'Nhà cung cấp', 'Pháp nhân', 'Chứng từ', 'Nội dung', 'Tăng nợ', 'Giảm nợ', 'Còn nợ', 'Sao kê ngân hàng', 'Tài khoản công ty'], [15, 18, 34, 20, 24, 48, 21, 21, 21, 38, 28], report)
    for (const row of report.rows) {
        addRow(detail, [displayDate(report.dateFrom), row.supplier.code, row.supplier.name, row.legalEntity.code, '', 'Nợ đầu kỳ', '', '', money(row.opening), '', ''], [7, 8, 9], true)
        for (const item of row.movements) addRow(detail, [displayDate(item.date), row.supplier.code, row.supplier.name, row.legalEntity.code, item.documentNo, item.description,
            money(item.increase), money(item.decrease), money(item.balance), item.banks.map((bank) => bank.reference).join('\n'), item.banks.map((bank) => `${bank.bankCode} · ${bank.accountNo}`).join('\n'),
        ], [7, 8, 9])
        addRow(detail, [displayDate(report.dateTo), row.supplier.code, row.supplier.name, row.legalEntity.code, '', 'Nợ cuối kỳ', '', '', money(row.closing), '', ''], [7, 8, 9], true)
    }
    if (report.issues.length) {
        const pending = sheet(workbook, 'CAN KIEM TRA', 'CHỨNG TỪ CẦN KIỂM TRA', ['Mã NCC', 'Nhà cung cấp', 'Pháp nhân', 'Chứng từ', 'Nội dung'], [18, 38, 24, 28, 100], report)
        for (const issue of report.issues) addRow(pending, [issue.supplier.code, issue.supplier.name, issue.legalEntity.code, issue.documentNo, issue.message], [])
    }
    return Buffer.from(await workbook.xlsx.writeBuffer())
}
