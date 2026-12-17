import { BadRequestException } from '@nestjs/common'
import * as XLSX from 'xlsx'

/** Loại dòng của sổ chi tiết vật tư hàng hóa MISA, suy ra từ cột "Loại chứng từ". */
export type MisaRowKind =
    | 'SALE' // Xuất kho bán hàng: có số hóa đơn bán
    | 'SALE_RETURN' // Nhập kho từ hàng bán trả lại (gồm hủy hóa đơn)
    | 'PURCHASE' // Mua hàng nhập kho: diễn giải có "mã //<mã đơn mua>"
    | 'PURCHASE_RETURN' // Xuất trả lại hàng mua
    | 'TRANSFER' // Xuất / nhập chuyển kho nội bộ: diễn giải có mã đơn, lái xe, BKS
    | 'OTHER_IN' // Nhập kho khác
    | 'OTHER_OUT' // Xuất kho khác (hao hụt…)

export type MisaLedgerRow = {
    /** Số dòng trên file Excel, để người dùng dò lại. */
    rowNo: number
    kind: MisaRowKind
    /** Ngày chứng từ, YYYY-MM-DD. */
    date: string
    docNo: string
    invoiceNo: string
    description: string
    productCode: string
    productName: string
    uom: string
    unitPrice: number
    inQty: number
    inValue: number
    outQty: number
    outValue: number
    docType: string
    objectCode: string
    objectName: string
    /** Mã đơn trong diễn giải ("mã //TM2610…", "mã //B2610…"). */
    orderCode: string
    plate: string
    driver: string
}

export type MisaLedger = { month: string | null; title: string | null; rows: MisaLedgerRow[]; products: Array<{ code: string; name: string }> }

const text = (value: unknown) => (value == null ? '' : String(value).trim())
const num = (value: unknown) => {
    if (value == null || value === '') return 0
    if (typeof value === 'number') return value
    const cleaned = String(value).trim().replace(/\./g, '').replace(',', '.')
    const parsed = Number(cleaned)
    return Number.isFinite(parsed) ? parsed : 0
}

/** Chuẩn hóa để so: viết hoa, bỏ khoảng trắng. */
export const normCode = (value: string) => value.toUpperCase().replace(/\s+/g, '')
/** Số hóa đơn so theo phần số, bỏ số 0 đầu: "00014005" = "14005". */
export const normInvoiceNo = (value: string | null | undefined) => (value ?? '').replace(/\D/g, '').replace(/^0+/, '')

function dayOf(value: unknown): string {
    if (typeof value === 'number' && value > 0) {
        const parsed = XLSX.SSF.parse_date_code(value)
        if (parsed) return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`
    }
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(text(value))
    return match ? `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}` : ''
}

export function classifyMisaRow(docType: string, inQty: number, outQty: number): MisaRowKind {
    const type = docType.toLowerCase()
    if (type.includes('bán hàng') && type.startsWith('xuất')) return 'SALE'
    if (type.includes('bán trả lại')) return 'SALE_RETURN'
    if (type.includes('trả lại hàng mua')) return 'PURCHASE_RETURN'
    if (type.includes('mua hàng') || type.startsWith('mua')) return 'PURCHASE'
    if (type.includes('chuyển kho')) return 'TRANSFER'
    return inQty > 0 && !outQty ? 'OTHER_IN' : 'OTHER_OUT'
}

/** Mã đơn, lái xe, biển số nằm trong cột diễn giải do kế toán gõ. */
export function parseDescription(description: string) {
    const orderCode = /mã\s*\/\/\s*([A-Za-z0-9._-]+)/i.exec(description)?.[1] ?? ''
    // Biển số VN: 2 số tỉnh + 1–2 chữ (+ số) rồi 4–5 số; có khi kèm "BKS", có khi không.
    const plate = /(?:^|[\s,:;(])(\d{2}[A-Za-z]{1,2}\d?[\s.-]*\d{3}\.?\d{1,2})(?=$|[\s,;)])/.exec(description)?.[1]?.trim() ?? ''
    const driver = /lái xe[:\s]+([^,;]+?)(?=\s*(?:,|;|BKS|mã\s*\/\/|$))/i.exec(description)?.[1]?.trim().replace(/\.+$/, '') ?? ''
    return { orderCode, plate, driver }
}

const HEADER_KEYS: Record<string, string> = {
    'mã hàng': 'productCode',
    'tên hàng': 'productName',
    'ngày chứng từ': 'date',
    'ngày hạch toán': 'postingDate',
    'số chứng từ': 'docNo',
    'số hóa đơn': 'invoiceNo',
    'diễn giải': 'description',
    'đvt': 'uom',
    'đơn giá': 'unitPrice',
    'nhập': 'in',
    'xuất': 'out',
    'loại chứng từ': 'docType',
    'mã đối tượng': 'objectCode',
    'tên đối tượng': 'objectName',
}

/**
 * Đọc "Sổ chi tiết vật tư hàng hóa" xuất từ MISA. Cột nhận theo tiêu đề (không theo vị trí) để chịu được
 * việc MISA thêm / bớt cột; "Nhập" và "Xuất" có dòng tiêu đề phụ Số lượng / Giá trị ngay bên dưới.
 */
export function parseMisaLedger(buffer: Buffer): MisaLedger {
    let book: XLSX.WorkBook
    try {
        book = XLSX.read(buffer, { type: 'buffer', cellDates: false })
    } catch {
        throw new BadRequestException('Không đọc được file Excel.')
    }
    const sheet = book.Sheets[book.SheetNames[0]]
    const data = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null, raw: true, blankrows: true })

    const headerIndex = data.findIndex((row) => row.some((cell) => text(cell).toLowerCase() === 'số chứng từ') && row.some((cell) => text(cell).toLowerCase() === 'loại chứng từ'))
    if (headerIndex < 0) {
        throw new BadRequestException('File không phải "Sổ chi tiết vật tư hàng hóa" của MISA (không thấy cột Số chứng từ / Loại chứng từ).')
    }
    const header = data[headerIndex]
    const columns: Record<string, number> = {}
    header.forEach((cell, index) => {
        const key = HEADER_KEYS[text(cell).toLowerCase()]
        if (key && columns[key] === undefined) columns[key] = index
    })
    for (const required of ['productCode', 'docNo', 'in', 'out', 'docType']) {
        if (columns[required] === undefined) throw new BadRequestException(`Sổ MISA thiếu cột "${Object.keys(HEADER_KEYS).find((k) => HEADER_KEYS[k] === required)}".`)
    }
    const cell = (row: unknown[], key: string, offset = 0) => (columns[key] === undefined ? null : row[columns[key] + offset])

    const titleLine = data.slice(0, headerIndex).map((row) => text(row[0])).find((value) => /tháng|năm|kỳ/i.test(value)) ?? null
    const monthMatch = titleLine ? /tháng\s+(\d{1,2})\s+năm\s+(\d{4})/i.exec(titleLine) : null
    const titleMonth = monthMatch ? `${monthMatch[2]}-${monthMatch[1].padStart(2, '0')}` : null

    const rows: MisaLedgerRow[] = []
    const products = new Map<string, string>()
    for (let index = headerIndex + 1; index < data.length; index++) {
        const row = data[index]
        const productCode = text(cell(row, 'productCode'))
        const docNo = text(cell(row, 'docNo'))
        if (!productCode || !docNo) continue // tiêu đề phụ, số dư đầu kỳ, dòng tổng cộng
        const inQty = num(cell(row, 'in'))
        const outQty = num(cell(row, 'out'))
        if (!inQty && !outQty) continue
        const docType = text(cell(row, 'docType'))
        const description = text(cell(row, 'description'))
        const productName = text(cell(row, 'productName'))
        products.set(productCode, productName)
        rows.push({
            rowNo: index + 1,
            kind: classifyMisaRow(docType, inQty, outQty),
            date: dayOf(cell(row, 'date')) || dayOf(cell(row, 'postingDate')),
            docNo,
            invoiceNo: text(cell(row, 'invoiceNo')),
            description,
            productCode,
            productName,
            uom: text(cell(row, 'uom')),
            unitPrice: num(cell(row, 'unitPrice')),
            inQty,
            inValue: num(cell(row, 'in', 1)),
            outQty,
            outValue: num(cell(row, 'out', 1)),
            docType,
            objectCode: text(cell(row, 'objectCode')),
            objectName: text(cell(row, 'objectName')),
            ...parseDescription(description),
        })
    }
    if (!rows.length) throw new BadRequestException('Sổ MISA không có dòng nhập / xuất nào.')

    // Kỳ: theo tiêu đề; không có thì theo tháng xuất hiện nhiều nhất.
    let month = titleMonth
    if (!month) {
        const counts = new Map<string, number>()
        for (const row of rows) if (row.date) counts.set(row.date.slice(0, 7), (counts.get(row.date.slice(0, 7)) ?? 0) + 1)
        month = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
    }
    return { month, title: titleLine, rows, products: [...products.entries()].map(([code, name]) => ({ code, name })) }
}
