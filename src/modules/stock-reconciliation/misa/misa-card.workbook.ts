import * as ExcelJS from 'exceljs'
import { cardWhere, type Discrepancy } from './misa-discrepancies'
import type { CardProduct, CardRow, CardSummary } from './misa-reconciliation.service'

/** Cột y như file thẻ kho kế toán đang làm tay (Kho_M.ANPH.xlsx). */
const HEADERS = [
    'Kho', 'Ngày xuất nhập kho', 'Loại xuất/nhập', 'Mã hàng', 'Nhập', 'Xuất', 'Tồn', 'Kho nhận hàng', 'BKS', 'Lái xe',
    'Đối tác', 'Khách hàng', 'Số hóa đơn mua hàng', 'Trạng thái kho', 'Mã đơn bán', 'Tên nhà cung cấp', 'Mã số thuế/CCCD',
    'Tên hàng', 'ĐVT', 'Số lượng mua', 'Đơn giá', 'Giá trị mua', 'Số lượng trả lại', 'Giá trị trả lại', 'Thuế GTGT',
    'Mã đơn mua', 'Ghi chú',
]
const WIDTHS = [11, 12, 10, 22, 12, 12, 12, 16, 13, 20, 16, 30, 14, 15, 24, 30, 15, 26, 7, 13, 12, 16, 12, 14, 12, 24, 48]
/** Lít thường là số nguyên; có phần lẻ thì hiện 2 số lẻ (định dạng #,##0.### để lại dấu chấm thừa). */
const qtyFormat = (value: unknown) => (typeof value === 'number' && !Number.isInteger(Math.round(value * 1000) / 1000) ? '#,##0.00;[Red]-#,##0.00' : '#,##0;[Red]-#,##0;0')
const MONEY = '#,##0;[Red]-#,##0;""'
const VARIANCE_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } }
const MISSING_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFCE4E4' } }
const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } }

const STATUS_TEXT: Partial<Record<CardRow['status'], string>> = {
    VARIANCE: 'Lệch MISA',
    NOT_IN_MISA: 'Chưa có trên MISA',
    NO_INVOICE: 'Chưa xuất HĐ',
}
const warehouseLabel = (name: string) => (/^kho\s/i.test(name.trim()) ? name.trim() : `Kho ${name.trim()}`)
const day = (key: string) => new Date(`${key}T00:00:00.000Z`)

function sheetName(name: string, used: Set<string>) {
    const base = name.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31).trim() || 'Sheet'
    let candidate = base
    for (let index = 2; used.has(candidate); index++) candidate = `${base.slice(0, 28)} (${index})`
    used.add(candidate)
    return candidate
}

const ISSUE_HEADERS = ['STT', 'Loại lệch', 'Ở đâu', 'Mặt hàng', 'Ngày', 'Chứng từ', 'SL hệ thống', 'SL MISA', 'Chênh (HT − MISA)', 'Ghi chú']
const ISSUE_WIDTHS = [6, 30, 34, 26, 12, 40, 14, 14, 16, 70]

/** Sheet đầu: các chỗ lệch của thẻ (lệch ở đâu, chứng từ nào, hai bên bao nhiêu). */
function addIssueSheet(workbook: ExcelJS.Workbook, card: { summary: CardSummary; discrepancies: Discrepancy[]; hasLedger: boolean }) {
    const sheet = workbook.addWorksheet('Cảnh báo lệch', { views: [{ state: 'frozen', ySplit: 3 }] })
    sheet.columns = ISSUE_WIDTHS.map((width) => ({ width }))
    const title = sheet.getRow(1)
    title.getCell(1).value = !card.hasLedger
        ? 'Chưa tải sổ MISA tháng này: chưa đối soát.'
        : card.discrepancies.length
            ? `CÓ ${card.discrepancies.length} CHỖ LỆCH với MISA – ${cardWhere(card.summary)}`
            : `Đã đối soát với MISA – ${cardWhere(card.summary)}: KHÔNG CÓ LỆCH`
    title.font = { bold: true, size: 13, color: { argb: card.discrepancies.length ? 'FFC00000' : 'FF2E7D32' } }
    const header = sheet.getRow(3)
    header.values = ISSUE_HEADERS
    header.font = { bold: true }
    header.fill = HEADER_FILL
    header.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
    card.discrepancies.forEach((item, index) => {
        const line = sheet.getRow(4 + index)
        line.values = [index + 1, item.kindLabel, item.where, item.productName, item.date ? day(item.date) : '', item.docs, item.systemQty, item.misaQty, item.diff, item.note]
        line.fill = item.kind === 'QTY_VARIANCE' ? VARIANCE_FILL : MISSING_FILL
        line.alignment = { vertical: 'top', wrapText: true }
        for (const column of [7, 8, 9]) {
            const target = line.getCell(column)
            if (typeof target.value === 'number') target.numFmt = qtyFormat(target.value)
        }
    })
    sheet.getColumn(5).numFmt = 'dd/mm/yyyy'
}

/** Thẻ kho NCC × kho sau đối soát MISA: sheet cảnh báo lệch, rồi mỗi mặt hàng một sheet (dòng lệch tô vàng, chưa có trên MISA tô hồng). */
export async function buildMisaCardWorkbook(card: { summary: CardSummary; products: CardProduct[]; discrepancies: Discrepancy[]; hasLedger: boolean }) {
    const workbook = new ExcelJS.Workbook()
    const used = new Set<string>(['Cảnh báo lệch'])
    addIssueSheet(workbook, card)
    const kho = card.summary.supplier.code || card.summary.supplier.name
    const receivingWarehouse = warehouseLabel(card.summary.warehouse.name)
    for (const item of card.products) {
        const sheet = workbook.addWorksheet(sheetName(item.product.name, used), { views: [{ state: 'frozen', ySplit: 4 }] })
        sheet.columns = WIDTHS.map((width) => ({ width }))
        sheet.getRow(1).values = ['NCC', card.summary.supplier.name]
        sheet.getRow(2).values = ['Mã hàng', item.product.code]
        for (const rowNo of [1, 2]) sheet.getRow(rowNo).getCell(1).font = { bold: true }
        const header = sheet.getRow(4)
        header.values = HEADERS
        header.font = { bold: true }
        header.fill = HEADER_FILL
        header.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
        header.height = 32

        const opening = sheet.getRow(5)
        opening.getCell(1).value = 'Tồn đầu kỳ'
        opening.getCell(7).value = item.opening
        opening.font = { bold: true }

        let rowNo = 6
        for (const row of item.rows) {
            const purchase = row.purchase
            const line = sheet.getRow(rowNo++)
            line.values = [
                kho,
                day(row.date),
                row.direction === 'IN' ? 'Nhập' : 'Xuất',
                item.product.name,
                row.inQty,
                row.outQty,
                row.balance,
                receivingWarehouse,
                row.plate,
                row.driver,
                row.partnerCode || row.partnerName,
                row.direction === 'OUT' ? row.customerName : '',
                row.invoiceNos.join(', '),
                row.takeMode,
                row.orderNo,
                purchase?.supplierName ?? '',
                purchase?.taxCode ?? '',
                purchase?.productName ?? '',
                purchase?.uom ?? '',
                purchase ? purchase.qty : null,
                purchase ? purchase.unitPrice : null,
                purchase ? purchase.value : null,
                purchase?.returnQty || null,
                purchase?.returnValue || null,
                null,
                purchase?.orderCode || (row.kind === 'RECEIPT' ? row.orderNo : ''),
                [STATUS_TEXT[row.status], row.note].filter(Boolean).join(': ') || (row.kind !== 'DELIVERY' && row.kind !== 'RECEIPT' ? row.kindLabel : ''),
            ]
            if (row.status === 'VARIANCE') line.fill = VARIANCE_FILL
            else if (row.status === 'NOT_IN_MISA' || row.status === 'NO_INVOICE') line.fill = MISSING_FILL
        }
        const total = sheet.getRow(rowNo)
        total.getCell(1).value = 'TỔNG CỘNG'
        total.getCell(5).value = item.inQty
        total.getCell(6).value = item.outQty
        total.getCell(7).value = item.closing
        total.font = { bold: true }

        sheet.getColumn(2).numFmt = 'dd/mm/yyyy'
        for (let index = 5; index <= rowNo; index++) {
            for (const column of [5, 6, 7, 20, 23]) {
                const target = sheet.getRow(index).getCell(column)
                if (typeof target.value === 'number') target.numFmt = qtyFormat(target.value)
            }
        }
        for (const column of [21, 22, 24, 25]) sheet.getColumn(column).numFmt = MONEY
        sheet.getColumn(27).alignment = { wrapText: true, vertical: 'top' }
    }
    if (!card.products.length) workbook.addWorksheet('Trống').getCell('A1').value = 'Thẻ kho không có phát sinh trong tháng.'
    return Buffer.from(await workbook.xlsx.writeBuffer())
}
