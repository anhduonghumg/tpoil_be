import { BadRequestException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import * as XLSX from 'xlsx'

export type Template = 'TP' | 'HGK'
export type ImportOptions = {
    template: Template
    mode: 'TP' | 'NCC'
    sheets: string[]
    dateFrom: string
    dateTo: string
    basis: 'ACTUAL' | 'V15'
    productMapping: Record<string, string>
}
export type ExternalRow = {
    key: string; rowNo: number; sheet: string; date: string; productCode: string
    receiptNo: string; orderNo: string; plate: string; owner: string
    actualQty: string | null; v15Qty: string | null; cancelled: boolean
    closingQty: string | null; raw: unknown[]; errors: string[]
}
export type InternalRow = {
    key: string; date: string; productId: string; productName: string
    receiptNo: string; orderNo: string; plate: string; releaseCode: string | null
    actualQty: string | null; v15Qty: string | null; cancelled: boolean
}
export type Decision = { internalKey?: string; note: string; accepted?: boolean; by: string; at: string }
export type ResultRow = {
    key: string; external: ExternalRow | null; internal: InternalRow | null
    status: string; candidates: string[]; actualDelta: string | null; v15Delta: string | null
    note?: string; resolved: boolean
}
/** Statuses a note alone cannot resolve: the file, the mapping or the matched document must change. */
export const UNACCEPTABLE = ['INVALID', 'UNMAPPED', 'AMBIGUOUS', 'NOT_COMPARABLE', 'POTENTIAL_DUPLICATE']
/** Each supplier file layout implies which stock it covers: TP = our goods held at their depot, HGK = undelivered supplier lots. */
export const TEMPLATE_MODE: Record<Template, 'TP' | 'NCC'> = { TP: 'TP', HGK: 'NCC' }
export function dayKey(date: Date): string {
    return new Date(date.getTime() + 7 * 3600_000).toISOString().slice(0, 10)
}
const validDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s
export function validatePeriod(from: string, to: string) {
    if (!validDay(from) || !validDay(to) || from > to || from.slice(0, 4) !== to.slice(0, 4) ||
        Date.parse(to) - Date.parse(from) > 92 * 86400_000) {
        throw new BadRequestException('Chọn kỳ hợp lệ, cùng năm và không quá 93 ngày.')
    }
}
const text = (v: unknown) => v == null ? '' : String(v).trim()
export const normalizeRef = (v: string) => v.trim().toUpperCase().replace(/\s+/g, '')
export const normalizePlate = (v: string) => normalizeRef(v).replace(/[^A-Z0-9]/g, '')
const MAX_QTY = '999999999999'
export function quantity(v: unknown): string | null {
    if (v == null || text(v) === '') return null
    if (typeof v === 'number') {
        if (!Number.isFinite(v) || v < 0) throw new Error('Số lượng không hợp lệ')
        // Formula cells carry binary float noise (e.g. 4938.000000000001); round instead of rejecting.
        const d = new Prisma.Decimal(v).toDecimalPlaces(6)
        if (d.greaterThan(MAX_QTY)) throw new Error('Số lượng vượt giới hạn')
        return d.toString()
    }
    let value = text(v)
    // The supplied Vietnamese reports use dot grouping and comma decimals.
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(value)) value = value.replace(/\./g, '')
    value = value.replace(',', '.')
    if (!/^\d+(\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) throw new Error('Số lượng không hợp lệ')
    const d = new Prisma.Decimal(value)
    if (d.greaterThan(MAX_QTY) || d.decimalPlaces() > 6) throw new Error('Số lượng vượt giới hạn')
    return d.toString()
}
function sourceDate(value: unknown, year: string): string {
    if (typeof value === 'number') {
        const d = XLSX.SSF.parse_date_code(value)
        if (!d) throw new Error('Ngày không hợp lệ')
        return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`
    }
    const match = text(value).match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/)
    if (!match) throw new Error('Ngày phải có dạng ngày/tháng')
    const result = `${match[3] || year}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`
    validatePeriod(result, result)
    return result
}
/** Suppliers name daily files like "TP 27-9-2026.xlsx"; the date is only a suggestion the user confirms. */
export function dateFromFileName(fileName: string): string | null {
    const dmy = fileName.match(/(\d{1,2})[-._ ](\d{1,2})[-._ ](\d{4})/)
    const ymd = fileName.match(/(\d{4})[-._ ](\d{1,2})[-._ ](\d{1,2})/)
    const parts = ymd ? [ymd[1], ymd[2], ymd[3]] : dmy ? [dmy[3], dmy[2], dmy[1]] : null
    if (!parts) return null
    const [y, m, d] = parts
    const day = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`
    return validDay(day) ? day : null
}

function readBook(buffer: Buffer): XLSX.WorkBook {
    try { return XLSX.read(buffer, { type: 'buffer', sheetRows: 10002, cellFormula: false }) }
    catch { throw new BadRequestException('Không đọc được file Excel.') }
}
function sheetData(book: XLSX.WorkBook, name: string): unknown[][] {
    const sheet = book.Sheets[name]
    if (!sheet) throw new BadRequestException(`File không có sheet "${name}".`)
    const range = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref'] || 'A1')
    if (range.e.r > 10000 || range.e.c > 40) throw new BadRequestException(`Sheet "${name}" vượt giới hạn 10.000 dòng / 41 cột.`)
    // Explicit range preserves physical Excel row numbers, including leading blank rows.
    return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null, range: 0, blankrows: true })
}
function detectTemplate(data: unknown[][]): Template | null {
    if (text(data[0]?.[2]).includes('phiếu') && text(data[0]?.[8]).includes('xe')) return 'TP'
    if (text(data[0]?.[1]) === 'Ngày lấy hàng' && text(data[0]?.[9]) === 'Hàng đã lấy') return 'HGK'
    return null
}
const TEMPLATE_NAMES: Record<Template, string> = { TP: 'phiếu xuất kho (TP)', HGK: 'hàng gửi kho lũy kế (HGK)' }
/** HGK sheets carry the supplier's depot code (e.g. "HL", "NĐV") under "Kho" on the lot header row. */
const hgkSource = (data: unknown[][]) => text(data[1]?.[8]) || text(data[2]?.[8]) || null

type SheetContext = { day: string; year: string; basis: 'ACTUAL' | 'V15' }
function parseSheet(name: string, data: unknown[][], template: Template, ctx: SheetContext): ExternalRow[] {
    const rows: ExternalRow[] = []
    const base = (r: unknown[], index: number): ExternalRow => ({
        key: `${name}:${index + 1}`, rowNo: index + 1, sheet: name,
        date: '', productCode: '', receiptNo: '', orderNo: '', plate: '', owner: '',
        actualQty: null, v15Qty: null, cancelled: false, closingQty: null, raw: r, errors: [],
    })
    if (template === 'TP') {
        const products = [[9, 'RON95-III'], [11, 'E10'], [13, 'DO005'], [15, 'DO0001']] as const
        for (let i = 2; i < data.length; i++) {
            const r = data[i]
            if (!r.some(v => v != null && text(v) !== '') || text(r[1]) === 'RPT_SUMTOTAL') continue
            let count = 0
            for (const [col, code] of products) {
                if (text(r[col]) === '' && text(r[col + 1]) === '') continue
                const row = base(r, i)
                row.key += `:${code}`; row.date = ctx.day; row.productCode = code
                row.receiptNo = text(r[2]); row.owner = text(r[1]); row.plate = text(r[8])
                row.cancelled = /hủy|huỷ/i.test(text(r[4]))
                if (!row.receiptNo) row.errors.push('Thiếu số phiếu xuất')
                if (!row.cancelled && text(r[4]) !== 'Đã hoàn thiện') row.errors.push('Trạng thái phiếu chưa hoàn thiện')
                try { row.actualQty = quantity(r[col]); row.v15Qty = quantity(r[col + 1]) }
                catch (e) { row.errors.push((e as Error).message) }
                rows.push(row); count++
            }
            if (!count) {
                const row = base(r, i); row.date = ctx.day
                row.errors.push('Dòng không có số lượng/mặt hàng nhận diện được'); rows.push(row)
            }
        }
        return rows
    }
    for (let i = 2; i < data.length; i++) {
        const r = data[i]
        if (!text(r[1]) && !text(r[9]) && !text(r[11]) && !text(r[12])) continue // lot header / balance-only rows
        const row = base(r, i)
        row.owner = text(r[0]); row.orderNo = text(r[2]); row.plate = text(r[4]); row.productCode = text(r[7] || data[1]?.[7])
        row.cancelled = /hủy|huỷ/i.test(text(r[12]))
        try {
            row.date = sourceDate(r[1], ctx.year)
            const qty = quantity(row.cancelled ? r[11] : r[9])
            if (qty === null) row.errors.push('Thiếu số lượng')
            if (row.cancelled && quantity(r[9]) !== null) row.errors.push('Dòng hủy vẫn có lượng đã lấy')
            if (!row.cancelled && text(r[11])) row.errors.push('Có lượng ở cột hủy nhưng thiếu trạng thái hủy')
            if (ctx.basis === 'ACTUAL') row.actualQty = qty
            else row.v15Qty = qty
            row.closingQty = quantity(r[10])
        } catch (e) { row.errors.push((e as Error).message) }
        rows.push(row)
    }
    return rows
}
function markDuplicates(rows: ExternalRow[]) {
    const repeated = new Map<string, string[]>()
    for (const row of rows.filter(r => r.date && r.orderNo && r.plate && !r.cancelled)) {
        const signature = [row.date, row.orderNo, normalizePlate(row.plate), row.actualQty, row.v15Qty].join('|')
        repeated.set(signature, [...(repeated.get(signature) || []), row.key])
    }
    const duplicateRows = new Set([...repeated.values()].filter(keys => keys.length > 1).flat())
    for (const row of rows) if (duplicateRows.has(row.key)) row.errors.push('Có dòng cùng ngày, lệnh, xe và số lượng. Hãy xác nhận đây là nhiều chuyến thật hay dữ liệu lặp.')
}

export function parseReport(buffer: Buffer, options: ImportOptions) {
    validatePeriod(options.dateFrom, options.dateTo)
    if (options.template === 'TP' && options.dateFrom !== options.dateTo) {
        throw new BadRequestException('File phiếu xuất TP không ghi ngày từng dòng: chọn một ngày đối chiếu.')
    }
    const book = readBook(buffer)
    const rows: ExternalRow[] = []
    const sources = new Set<string>()
    for (const name of options.sheets) {
        const data = sheetData(book, name)
        if (detectTemplate(data) !== options.template) {
            throw new BadRequestException(`Sheet "${name}" không phải mẫu ${TEMPLATE_NAMES[options.template]}.`)
        }
        rows.push(...parseSheet(name, data, options.template, { day: options.dateFrom, year: options.dateFrom.slice(0, 4), basis: options.basis }))
        const source = options.template === 'HGK' ? hgkSource(data) : null
        if (source) sources.add(source)
    }
    if (options.template === 'HGK') markDuplicates(rows)
    if (!rows.length) throw new BadRequestException('File không có dòng dữ liệu.')
    const warnings = options.template === 'TP'
        ? ['Số phiếu XK là số của kho bên NCC: hệ thống khớp theo biển số xe, ngày và mặt hàng.']
        : ['File HGK là số liệu lũy kế: chỉ đối chiếu các dòng trong ngày đã chọn. Cột "Tồn" chỉ để tham khảo.']
    return { rows, warnings, sheets: book.SheetNames, sourceWarehouse: [...sources].join(', ') || null }
}

export type InspectGroup = {
    sheets: string[]; sourceWarehouse: string | null; productCodes: string[]
    rowCount: number; errorCount: number; dates: string[]
}
/**
 * Reads a supplier file without any user input: recognises the layout, the day it covers and, for
 * HGK, one group per supplier depot (each depot maps to one of our warehouses, i.e. one session).
 */
export function inspectReport(buffer: Buffer, fileName: string, today: string) {
    const book = readBook(buffer)
    const detected = book.SheetNames.map(name => ({ name, data: sheetData(book, name) }))
        .map(s => ({ ...s, template: detectTemplate(s.data) }))
    const template: Template | undefined = detected.some(s => s.template === 'TP') ? 'TP' : detected.some(s => s.template === 'HGK') ? 'HGK' : undefined
    if (!template) {
        throw new BadRequestException('File không đúng mẫu đối chiếu đã hỗ trợ (phiếu xuất kho TP hoặc bảng hàng gửi kho HGK).')
    }
    const fileDate = dateFromFileName(fileName)
    const day = fileDate ?? today
    const bySource = new Map<string, { sheets: string[]; rows: ExternalRow[] }>()
    for (const s of detected.filter(x => x.template === template)) {
        const source = template === 'HGK' ? hgkSource(s.data) ?? '' : ''
        const group = bySource.get(source) ?? { sheets: [], rows: [] }
        group.sheets.push(s.name)
        group.rows.push(...parseSheet(s.name, s.data, template, { day, year: day.slice(0, 4), basis: 'ACTUAL' }))
        bySource.set(source, group)
    }
    const groups: InspectGroup[] = [...bySource.entries()].map(([source, g]) => ({
        sheets: g.sheets, sourceWarehouse: source || null,
        productCodes: [...new Set(g.rows.map(r => r.productCode).filter(Boolean))],
        rowCount: g.rows.length, errorCount: g.rows.filter(r => r.errors.length).length,
        dates: template === 'HGK' ? [...new Set(g.rows.map(r => r.date).filter(Boolean))].sort() : [],
    }))
    const latest = groups.flatMap(g => g.dates).sort().pop() ?? null
    return { template, mode: TEMPLATE_MODE[template], fileDate, suggestedDate: template === 'TP' ? fileDate : latest, groups }
}
const INTERNAL_FIELDS = ['key', 'date', 'productId', 'productName', 'receiptNo', 'orderNo', 'plate',
    'releaseCode', 'actualQty', 'v15Qty', 'cancelled'] as const
/** Postgres JSONB reorders object keys, so snapshots are compared by a fixed field order, never raw JSON. */
export function internalRowFingerprint(row: InternalRow): string {
    return JSON.stringify(INTERNAL_FIELDS.map(field => row[field] ?? null))
}
export function internalFingerprint(rows: InternalRow[]): string {
    return rows.map(internalRowFingerprint).join('\n')
}
const sameQty = (row: ExternalRow, c: InternalRow) => {
    const pairs = ([['actualQty', 'actualQty'], ['v15Qty', 'v15Qty']] as const).filter(([e]) => row[e] !== null)
    return pairs.length > 0 && pairs.every(([e, i]) => c[i] !== null && new Prisma.Decimal(row[e]!).equals(c[i]!))
}
/**
 * Candidates share day and product, plus the plate or the receipt number. The supplier's receipt
 * number (TP "Số phiếu XK") is their own numbering and rarely equals ours, so the plate is the main key.
 * Ties narrow by receipt number, then order number, then exact quantity; still tied means a user picks.
 */
function autoPick(row: ExternalRow, candidates: InternalRow[]): string {
    let pool = candidates
    const narrow = (keep: (c: InternalRow) => boolean) => {
        const kept = pool.filter(keep)
        if (kept.length) pool = kept
    }
    if (pool.length > 1 && row.receiptNo) narrow(c => normalizeRef(c.receiptNo) === normalizeRef(row.receiptNo))
    if (pool.length > 1 && row.orderNo) narrow(c => normalizeRef(c.orderNo) === normalizeRef(row.orderNo))
    if (pool.length > 1) narrow(c => sameQty(row, c))
    return pool.length === 1 ? pool[0].key : ''
}
export function reconcile(rows: ExternalRow[], internal: InternalRow[], options: ImportOptions, decisions: Record<string, Decision> = {}): ResultRow[] {
    const active = rows.filter(r => !r.date || (r.date >= options.dateFrom && r.date <= options.dateTo))
    const used = new Set<string>()
    const claims = new Map<string, number>()
    const results: ResultRow[] = []
    const candidateMap = new Map<string, InternalRow[]>()
    for (const row of active) {
        const productId = options.productMapping[row.productCode]
        const candidates = internal.filter(i => i.productId === productId && i.date === row.date &&
            ((!!row.plate && normalizePlate(i.plate) === normalizePlate(row.plate)) ||
                (!!row.receiptNo && normalizeRef(i.receiptNo) === normalizeRef(row.receiptNo))))
        candidateMap.set(row.key, candidates)
        const selected = decisions[row.key]?.internalKey || autoPick(row, candidates)
        if (selected) claims.set(selected, (claims.get(selected) || 0) + 1)
    }
    for (const row of active) {
        const decision = decisions[row.key]
        const candidates = candidateMap.get(row.key) || []
        const productId = options.productMapping[row.productCode]
        const selected = decision?.internalKey || autoPick(row, candidates)
        const match = internal.find(i => i.key === selected && i.productId === productId && i.date === row.date) || null
        const delta = (a: string | null, b: string | null) => a !== null && b !== null ? new Prisma.Decimal(a).minus(b).toString() : null
        const actualDelta = match ? delta(row.actualQty, match.actualQty) : null
        const v15Delta = match ? delta(row.v15Qty, match.v15Qty) : null
        let status: string
        if (row.errors.some(error => !error.startsWith('Có dòng cùng ngày'))) status = 'INVALID'
        else if (row.errors.length && !decisions[row.key]?.note.trim()) status = 'POTENTIAL_DUPLICATE'
        else if (!productId) status = 'UNMAPPED'
        else if (selected && (!match || (claims.get(selected) || 0) > 1)) status = 'AMBIGUOUS'
        else if (!match) status = candidates.length ? 'AMBIGUOUS' : (row.cancelled ? 'CANCELLED' : 'EXTERNAL_ONLY')
        else if (match.releaseCode !== options.mode) status = 'WRONG_MODE'
        else if (row.cancelled !== match.cancelled) status = 'CANCEL_CONFLICT'
        else if (row.cancelled) status = 'CANCELLED'
        else if ((row.actualQty !== null && actualDelta === null) || (row.v15Qty !== null && v15Delta === null) ||
            (actualDelta === null && v15Delta === null)) status = 'NOT_COMPARABLE'
        else status = [actualDelta, v15Delta].some(d => d !== null && d !== '0') ? 'VARIANCE' : 'MATCHED'
        if (match && status !== 'AMBIGUOUS' && status !== 'INVALID' && status !== 'UNMAPPED') used.add(match.key)
        const accepted = !!decision?.accepted && !!decision.note.trim() && !UNACCEPTABLE.includes(status)
        results.push({ key: row.key, external: row, internal: match, status, candidates: candidates.map(c => c.key),
            actualDelta, v15Delta, resolved: accepted || ['MATCHED', 'CANCELLED'].includes(status), note: decision?.note })
    }
    for (const row of internal) {
        // Documents of the other code (TP vs NCC) are kept only so a matched row can surface WRONG_MODE.
        if (used.has(row.key) || row.cancelled || (row.releaseCode && row.releaseCode !== options.mode)) continue
        const key = `internal:${row.key}`; const decision = decisions[key]
        results.push({ key, external: null, internal: row, status: 'INTERNAL_ONLY', candidates: [], actualDelta: null, v15Delta: null,
            resolved: !!decision?.accepted && !!decision.note.trim(), note: decision?.note })
    }
    return results
}
