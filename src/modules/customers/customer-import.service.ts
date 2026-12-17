import { BadRequestException, Injectable } from '@nestjs/common'
import { CustomerStatus, PartyRoleType, PartyType, Prisma } from '@prisma/client'
import { plainToInstance } from 'class-transformer'
import { validateSync, ValidationError } from 'class-validator'
import { invalidEmailIn, normalizeEmailList } from 'src/common/utils/email-list'
import ExcelJS from 'exceljs'
import * as XLSX from 'xlsx'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { CustomersService } from './customers.service'
import { CreateCustomerDto } from './dto/create-customer.dto'
import { UpdateCustomerDto } from './dto/update-customer.dto'
import { merchantCodeOf, PARTY_ROLE_SELECT } from './party-merchant.service'

export const IMPORT_COLUMNS = [
    ['code', 'Mã đối tác', 22], ['name', 'Tên đối tác *', 42], ['taxCode', 'Mã số thuế *', 23],
    ['billingAddress', 'Địa chỉ xuất hóa đơn *', 55], ['shippingAddress', 'Địa chỉ giao hàng', 40],
    ['contactEmail', 'Email', 30], ['contactPhone', 'Điện thoại', 22],
    ['merchantRole', 'Loại thương nhân', 24], ['merchantEffectiveFrom', 'Áp dụng từ ngày', 22],
    ['partnerRoles', 'Vai trò dịch vụ', 28], ['groupCode', 'Mã nhóm đối tác', 23],
    ['salesOwnerCode', 'Mã NV kinh doanh', 23], ['accountingOwnerCode', 'Mã NV kế toán', 23],
    ['documentOwnerCode', 'Mã NV chứng từ', 23], ['legalOwnerCode', 'Mã NV pháp chế', 23],
    ['managerOwnerCode', 'Mã người quản lý', 23],
    ['bankName', 'Ngân hàng', 28], ['bankCode', 'Mã ngân hàng', 20],
    ['accountNo', 'Số tài khoản', 25], ['accountName', 'Tên chủ tài khoản', 38],
    ['status', 'Trạng thái', 24], ['note', 'Ghi chú', 40],
] as const

export const SERVICE_ROLES: Record<string, PartyRoleType> = {
    'Chủ tàu': PartyRoleType.SHIP_OWNER, 'Vận tải biển': PartyRoleType.SEA_CARRIER,
    'Vận tải đường bộ': PartyRoleType.ROAD_CARRIER, 'Bảo hiểm': PartyRoleType.INSURER,
    'Giám định': PartyRoleType.SURVEYOR, 'Đại lý tàu': PartyRoleType.SHIPPING_AGENT,
    'Cho thuê kho / bồn': PartyRoleType.STORAGE_LESSOR, 'Đối tác khác': PartyRoleType.OTHER,
}
type MerchantTypeRow = { code: string; name: string; canSell: boolean; canBuy: boolean; isActive: boolean }
/** Loại thương nhân nhập được ở từng màn: khách hàng là loại mình bán cho, NCC là loại mình mua của. */
const fitsKind = (type: MerchantTypeRow, kind: 'CUSTOMER' | 'SUPPLIER') => type.isActive && (kind === 'CUSTOMER' ? type.canSell : type.canBuy)
/** Loại thương nhân trong danh mục: nhận mã (TNPP), tên đủ (Thương nhân phân phối) hoặc tên ngắn (Phân phối, Bán lẻ). */
function merchantOf(value: string, types: MerchantTypeRow[]) {
    const folded = fold(value)
    return types.find(type => normalizeCode(value) === type.code || folded === fold(type.name) || folded === fold(type.name).replace(/^(thuong nhan|mua ban truc tiep) /, ''))
}
const STATUSES = { 'Đang hoạt động': CustomerStatus.Active, 'Ngừng hoạt động': CustomerStatus.Inactive, 'Danh sách đen': CustomerStatus.Blacklisted }
const normalizeHeader = (value: string) => value.replace(/\*/g, '').trim().toLocaleLowerCase('vi')
const normalizeCode = (value: string) => value.trim().toUpperCase()
const normalizeTax = (value: string) => value.replace(/[\s-]/g, '').toUpperCase()
const fieldLabels = Object.fromEntries(IMPORT_COLUMNS.map(([key, label]) => [key, label.replace(' *', '')]))
Object.assign(fieldLabels, { bankAccounts: 'Tài khoản ngân hàng', bankName: 'Ngân hàng', bankCode: 'Mã ngân hàng', accountNo: 'Số tài khoản', accountName: 'Tên chủ tài khoản' })
const MAX_ROWS = 500
const HEADER_SCAN_ROWS = 20

export type ImportField = typeof IMPORT_COLUMNS[number][0]
export type CustomerImportLayout = {
    sheet?: string
    headerRow?: number
    mapping?: Record<string, number | null>
    /**
     * Giá trị chọn lại ngay trên bảng xem trước: { số dòng Excel: { trường: mã trong hệ thống } }.
     * '' = để trống; trường không có cột trong file vẫn gán được (giá trị mặc định cho dòng đó).
     */
    rowValues?: Record<string, Record<string, string>>
    /** Dòng Excel đã lưu ở lần nhập trước (lưu riêng dòng hợp lệ): bỏ qua khi đọc lại file. */
    skipRows?: number[]
    /** Chỉ lưu các dòng hợp lệ; dòng lỗi giữ lại để sửa tiếp. */
    onlyValid?: boolean
    /** Dòng trùng mã/MST với hồ sơ có sẵn mà người dùng chọn "cập nhật hồ sơ cũ" thay vì báo lỗi. */
    updateRows?: number[]
}
const REQUIRED_FIELDS: ImportField[] = ['name', 'taxCode', 'billingAddress']
/** Cột có danh sách giá trị trong hệ thống: chọn lại được trên bảng xem trước. */
/** Cột sửa tay (gõ chữ) trên bảng xem trước, không chọn từ danh sách. */
const TEXT_FIELD_LIST = ['code', 'name', 'taxCode', 'billingAddress', 'shippingAddress', 'contactEmail', 'contactPhone', 'bankName', 'bankCode', 'accountNo', 'accountName', 'note'] as const
const TEXT_FIELDS: readonly string[] = TEXT_FIELD_LIST
/** Mỗi dòng một giá trị riêng: không cho gán hàng loạt. */
const UNIQUE_FIELDS: readonly string[] = ['code', 'name', 'taxCode', 'accountNo']
export const VALUE_FIELDS = ['merchantRole', 'partnerRoles', 'groupCode', 'salesOwnerCode', 'accountingOwnerCode', 'documentOwnerCode', 'legalOwnerCode', 'managerOwnerCode', 'status', ...TEXT_FIELD_LIST] as const
type ValueField = typeof VALUE_FIELDS[number]
/** Giá trị chuẩn hóa "+NEW:DL" của cột nhóm: tạo nhóm DL (tên = giá trị trong file) lúc nhập. */
export const NEW_GROUP_PREFIX = '+NEW:'
const splitRoles = (value: string) => value.split(/[;,\n]/).map(item => item.trim()).filter(Boolean)
const has = (map: Record<string, string> | undefined, key: string) => Boolean(map) && Object.prototype.hasOwnProperty.call(map, key)

/** Lowercase, no Vietnamese accents, punctuation collapsed: "Mã số thuế (*)" -> "ma so thue". */
const fold = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
// Common titles in partner lists exported from other software (MISA, Fast, hand-made sheets).
const TITLE_ALIASES: Record<ImportField, string[]> = {
    code: ['ma doi tac', 'ma kh', 'ma khach hang', 'ma ncc', 'ma nha cung cap', 'ma doi tuong', 'ma dt', 'ma khach'],
    name: ['ten doi tac', 'ten kh', 'ten khach hang', 'ten ncc', 'ten nha cung cap', 'ten doi tuong', 'ten cong ty', 'ten don vi', 'ten', 'khach hang', 'nha cung cap', 'ten doanh nghiep'],
    taxCode: ['ma so thue', 'mst', 'ma thue', 'so thue'],
    billingAddress: ['dia chi xuat hoa don', 'dia chi', 'dia chi hoa don', 'dia chi xuat hd', 'dia chi tru so', 'dia chi dkkd', 'dia chi dang ky'],
    shippingAddress: ['dia chi giao hang', 'dia chi nhan hang', 'noi giao hang'],
    contactEmail: ['email', 'e mail', 'thu dien tu', 'dia chi email'],
    contactPhone: ['dien thoai', 'sdt', 'so dien thoai', 'dt', 'phone', 'so dt', 'di dong'],
    merchantRole: ['loai thuong nhan'],
    merchantEffectiveFrom: ['ap dung tu ngay'],
    partnerRoles: ['vai tro dich vu', 'vai tro'],
    groupCode: ['ma nhom doi tac', 'ma nhom', 'nhom kh', 'nhom khach hang', 'nhom doi tac', 'nhom'],
    salesOwnerCode: ['ma nv kinh doanh', 'nv kinh doanh', 'nhan vien kinh doanh', 'ma nvkd', 'nvkd', 'kinh doanh', 'nhan vien phu trach', 'nv phu trach'],
    accountingOwnerCode: ['ma nv ke toan', 'nv ke toan', 'nhan vien ke toan', 'ke toan', 'ke toan phu trach'],
    documentOwnerCode: ['ma nv chung tu', 'nv chung tu'],
    legalOwnerCode: ['ma nv phap che', 'nv phap che'],
    managerOwnerCode: ['ma nguoi quan ly', 'nguoi quan ly', 'quan ly', 'nv quan ly', 'ma nv quan ly'],
    bankName: ['ngan hang', 'ten ngan hang', 'mo tai ngan hang', 'tai ngan hang'],
    bankCode: ['ma ngan hang'],
    accountNo: ['so tai khoan', 'stk', 'tai khoan ngan hang', 'so tk', 'tk ngan hang'],
    accountName: ['ten chu tai khoan', 'chu tai khoan', 'ten tai khoan', 'chu tk'],
    status: ['trang thai', 'tinh trang'],
    note: ['ghi chu', 'dien giai'],
}
const ALIAS_INDEX = new Map<string, ImportField>()
for (const [key, label] of IMPORT_COLUMNS) {
    for (const alias of [fold(label), fold(key), ...TITLE_ALIASES[key]]) if (!ALIAS_INDEX.has(alias)) ALIAS_INDEX.set(alias, key)
}
const fieldForTitle = (title: string) => (title ? ALIAS_INDEX.get(fold(title)) : undefined)
/** The first column whose title is a known alias wins each field; other columns stay unmapped. */
export function suggestMapping(titles: string[]) {
    const mapping: Partial<Record<ImportField, number>> = {}
    titles.forEach((title, c) => {
        const field = fieldForTitle(title)
        if (field && mapping[field] === undefined) mapping[field] = c
    })
    return mapping
}

export type CustomerImportRow = {
    rowNumber: number
    code: string
    name: string
    taxCode: string
    billingAddress: string
    merchantRole: string
    errors: string[]
    data: CreateCustomerDto
    /** Giá trị gốc trong file của các cột tham chiếu, trước khi chuẩn hóa ('' = ô trống / không có cột). */
    source: Record<string, string>
    /** Giá trị đang dùng của các cột tham chiếu, sau khi người dùng chọn lại. */
    values: Record<string, string>
    /** Mã nhóm sẽ tạo mới lúc nhập (chọn "+ Tạo nhóm mới"). */
    newGroupCode?: string
    /** Hệ thống hiểu giá trị từng cột tham chiếu thành mã nào; null = chưa khớp, '' = để trống. */
    resolved?: Record<string, string | null>
    /** Mã hoặc MST đã có trong hệ thống: dòng này thường là khách cũ, bỏ khỏi file hoặc cập nhật hồ sơ cũ được. */
    existing?: boolean
    /** Người dùng chọn cập nhật hồ sơ cũ cho dòng này. */
    wantUpdate?: boolean
    /** Hồ sơ cũ sẽ được cập nhật và các thông tin thay đổi (rỗng = file không khác gì hồ sơ). */
    update?: { id: string; code: string; name: string; changes: string[] }
    /** Ô gây lỗi (để tô đỏ đúng ô trên bảng). */
    badFields?: string[]
}

type ValueOption = { value: string; label: string }

function dtoErrors(errors: ValidationError[], prefix = ''): string[] {
    return errors.flatMap(error => [
        ...Object.values(error.constraints ?? {}).map(() => `${fieldLabels[error.property] ?? prefix + error.property}: thiếu hoặc sai định dạng / vượt độ dài cho phép.`),
        ...dtoErrors(error.children ?? [], `${prefix}${error.property}.`),
    ])
}

function parseDate(cell: XLSX.CellObject | undefined): string | undefined {
    if (!cell || cell.v == null || cell.v === '') return undefined
    if (cell.v instanceof Date) return cell.v.toISOString().slice(0, 10)
    if (typeof cell.v === 'number') {
        const date = XLSX.SSF.parse_date_code(cell.v)
        if (date) return `${date.y}-${String(date.m).padStart(2, '0')}-${String(date.d).padStart(2, '0')}`
    }
    const value = String(cell.v).trim()
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
    const iso = match ? `${match[3]}-${match[2]}-${match[1]}` : value
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return 'INVALID'
    const date = new Date(`${iso}T00:00:00Z`)
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : 'INVALID'
}

@Injectable()
export class CustomerImportService {
    constructor(private readonly prisma: PrismaService, private readonly customers: CustomersService) {}

    private readSheet(buffer: Buffer, sheetName?: string) {
        let workbook: XLSX.WorkBook
        try { workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, sheetRows: MAX_ROWS + HEADER_SCAN_ROWS + 2 }) }
        catch { throw new BadRequestException('Không đọc được file Excel. Vui lòng sử dụng file .xlsx hoặc .xls.') }
        if (sheetName && !workbook.Sheets[sheetName]) throw new BadRequestException(`Không tìm thấy sheet ${sheetName} trong file.`)
        const name = sheetName ?? (workbook.Sheets['Nhập liệu'] ? 'Nhập liệu' : workbook.SheetNames[0])
        const sheet = name ? workbook.Sheets[name] : undefined
        if (!sheet?.['!ref']) throw new BadRequestException(name ? `Sheet ${name} không có dữ liệu.` : 'File Excel không có dữ liệu.')
        const range = XLSX.utils.decode_range(sheet['!ref'])
        if (range.e.c > 100) throw new BadRequestException('Sheet có quá nhiều cột (tối đa 100). Hãy xóa các cột thừa.')
        const fullRange = XLSX.utils.decode_range(String(sheet['!fullref'] ?? sheet['!ref']))
        return { sheetNames: workbook.SheetNames, name, sheet, range, fullRange }
    }

    private titles(sheet: XLSX.WorkSheet, range: XLSX.Range, r: number) {
        return Array.from({ length: range.e.c + 1 }, (_, c) => String(sheet[XLSX.utils.encode_cell({ r, c })]?.v ?? '').trim())
    }

    /** Header row (0-based): the row among the first rows that matches the most known titles. */
    private detectHeaderRow(sheet: XLSX.WorkSheet, range: XLSX.Range) {
        let best = 0, bestScore = 0
        for (let r = 0; r <= Math.min(range.e.r, HEADER_SCAN_ROWS - 1); r++) {
            const score = this.titles(sheet, range, r).filter(title => fieldForTitle(title)).length
            if (score > bestScore && score >= 2) { best = r; bestScore = score }
        }
        return best
    }

    private layoutOf(buffer: Buffer, layout: CustomerImportLayout = {}) {
        const read = this.readSheet(buffer, layout.sheet)
        const headerIndex = layout.headerRow ? layout.headerRow - 1 : this.detectHeaderRow(read.sheet, read.range)
        if (headerIndex > read.range.e.r) throw new BadRequestException(`Dòng tiêu đề ${headerIndex + 1} nằm ngoài dữ liệu của sheet.`)
        const titles = this.titles(read.sheet, read.range, headerIndex)
        let mapping: Partial<Record<ImportField, number>>
        if (layout.mapping) {
            mapping = {}
            for (const [field, column] of Object.entries(layout.mapping)) {
                if (column == null) continue
                if (!IMPORT_COLUMNS.some(([key]) => key === field)) throw new BadRequestException(`Trường không hợp lệ trong cách ghép cột: ${field}.`)
                if (!Number.isInteger(column) || column < 0 || column > read.range.e.c) throw new BadRequestException(`${fieldLabels[field]}: cột được chọn không có trong sheet.`)
                mapping[field as ImportField] = column
            }
        } else mapping = suggestMapping(titles)
        return { ...read, headerIndex, titles, mapping }
    }

    /** Reads the header row so the user can match file columns to system fields before validating. */
    inspect(buffer: Buffer, layout: Omit<CustomerImportLayout, 'mapping'> = {}) {
        const { sheetNames, name, sheet, range, headerIndex, titles, mapping } = this.layoutOf(buffer, { sheet: layout.sheet, headerRow: layout.headerRow })
        const columns = titles.map((title, c) => {
            const samples: string[] = []
            for (let r = headerIndex + 1; r <= range.e.r && samples.length < 3; r++) {
                const cell = sheet[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined
                const value = cell?.w ?? cell?.v
                if (value != null && String(value).trim()) samples.push(String(value).trim().slice(0, 80))
            }
            return { index: c, letter: XLSX.utils.encode_col(c), title, samples }
        }).filter(column => column.title || column.samples.length)
        return {
            sheets: sheetNames, sheet: name, headerRow: headerIndex + 1, maxHeaderRow: Math.min(range.e.r + 1, HEADER_SCAN_ROWS),
            columns, mapping,
            fields: IMPORT_COLUMNS.map(([key, label]) => ({ key, label: label.replace(' *', ''), required: REQUIRED_FIELDS.includes(key) })),
        }
    }

    parse(buffer: Buffer, kind: 'CUSTOMER' | 'SUPPLIER', layout?: CustomerImportLayout): CustomerImportRow[] {
        const { sheet, range, fullRange, headerIndex, mapping } = this.layoutOf(buffer, layout)
        if (fullRange.e.r - headerIndex > MAX_ROWS) throw new BadRequestException(`Mỗi file tối đa ${MAX_ROWS} dòng dữ liệu. Hãy chia nhỏ file.`)
        const columns = new Map(Object.entries(mapping) as [ImportField, number][])
        for (const key of REQUIRED_FIELDS) {
            if (!columns.has(key)) throw new BadRequestException(`Chưa chọn cột cho trường bắt buộc: ${fieldLabels[key]}.`)
        }
        const rows: CustomerImportRow[] = []
        const skipped = new Set(layout?.skipRows ?? [])
        for (let r = headerIndex + 1; r <= range.e.r; r++) {
            if (skipped.has(r + 1)) continue
            const errors: string[] = []
            const cells = Object.fromEntries([...columns].map(([key, c]) => [key, sheet[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined]))
            const raw: Record<string, string> = Object.fromEntries(Object.entries(cells).map(([key, cell]) => [key, cell?.v == null ? '' : String(cell.v).trim()]))
            if (Object.values(raw).every(value => !value)) continue
            // Cột tham chiếu: giá trị người dùng chọn lại trên bảng xem trước thay cho giá trị trong file.
            const source: Record<string, string> = {}
            const override = layout?.rowValues?.[String(r + 1)]
            for (const field of VALUE_FIELDS) {
                source[field] = raw[field] ?? ''
                raw[field] = has(override, field) ? override![field] : source[field]
            }
            for (const [key, cell] of Object.entries(cells)) {
                // Ô đã sửa trên bảng: dùng giá trị người dùng gõ, không xét định dạng ô Excel nữa.
                if (has(override, key)) continue
                if (cell?.f) errors.push(`${fieldLabels[key]}: không chấp nhận công thức; hãy dán giá trị.`)
                if (['code', 'taxCode', 'contactPhone', 'accountNo'].includes(key) && cell?.v != null && typeof cell.v !== 'string') {
                    // A number keeps its digits only if the cell shows them (custom 000 format) or no leading zero can be missing.
                    const shown = typeof cell.w === 'string' && /^\d+$/.test(cell.w.trim()) ? cell.w.trim() : String(cell.v)
                    if (key === 'taxCode' && /^[1-9]\d{9}$/.test(shown)) raw[key] = shown
                    else if (key === 'contactPhone' && /^0\d{9,10}$/.test(shown)) raw[key] = shown
                    else if (key === 'contactPhone' && /^[1-9]\d{8}$/.test(shown)) raw[key] = `0${shown}`
                    else errors.push(`${fieldLabels[key]}: Excel đang lưu dạng số nên có thể mất số 0 đầu (${shown}); hãy đổi cột sang Văn bản (Text) và nhập lại.`)
                }
            }
            // Loại thương nhân được đối chiếu với danh mục lúc kiểm tra (validate).
            const merchant = raw.merchantRole || undefined
            const roles = splitRoles(raw.partnerRoles ?? '').map(value => {
                const role = Object.entries(SERVICE_ROLES).find(([label, key]) => normalizeHeader(label) === normalizeHeader(value) || key === normalizeCode(value))?.[1]
                if (!role) errors.push(`Vai trò dịch vụ không hợp lệ: ${value}.`)
                return role
            }).filter((role): role is PartyRoleType => Boolean(role))
            const date = parseDate(cells.merchantEffectiveFrom)
            if (date === 'INVALID') errors.push('Áp dụng từ ngày: nhập ngày hợp lệ theo dd/mm/yyyy hoặc yyyy-mm-dd.')
            if (date && !merchant) errors.push('Áp dụng từ ngày: chỉ được nhập khi có loại thương nhân.')
            const status = raw.status ? (STATUSES[raw.status] ?? Object.values(CustomerStatus).find(value => value === raw.status)) : CustomerStatus.Active
            if (!status) errors.push('Trạng thái không hợp lệ; hãy chọn từ danh sách trong mẫu.')
            const bankValues = [raw.bankName, raw.bankCode, raw.accountNo, raw.accountName]
            if (bankValues.some(Boolean) && ![raw.bankName, raw.accountNo, raw.accountName].every(Boolean)) errors.push('Tài khoản ngân hàng: phải đủ ngân hàng, số tài khoản và tên chủ tài khoản.')
            const data = plainToInstance(CreateCustomerDto, {
                code: raw.code || undefined, name: raw.name, taxCode: raw.taxCode, billingAddress: raw.billingAddress,
                shippingAddress: raw.shippingAddress || undefined, contactEmail: raw.contactEmail || undefined,
                contactPhone: raw.contactPhone || undefined,
                merchantEffectiveFrom: date, partnerRoles: [...new Set(roles)], partyType: kind as PartyType,
                bankAccounts: bankValues.some(Boolean) ? [{ bankName: raw.bankName, bankCode: raw.bankCode || undefined, accountNo: raw.accountNo, accountName: raw.accountName, isDefault: true }] : undefined,
                status, note: raw.note || undefined,
            })
            // Email sai: chỉ rõ địa chỉ nào sai thay cho câu báo chung.
            const badEmail = invalidEmailIn(raw.contactEmail)
            if (badEmail) errors.push(`Email không hợp lệ: ${badEmail}. Nhiều email thì ngăn bằng dấu chấm phẩy (;).`)
            errors.push(...dtoErrors(validateSync(data).filter(error => !(badEmail && error.property === 'contactEmail'))))
            rows.push({ rowNumber: r + 1, wantUpdate: layout?.updateRows?.includes(r + 1) || undefined, code: data.code ?? '', name: data.name ?? '', taxCode: data.taxCode ?? '', billingAddress: data.billingAddress ?? '', merchantRole: merchant ?? '', errors: [...new Set(errors)], data, source, values: Object.fromEntries(VALUE_FIELDS.map(field => [field, raw[field] ?? ''])),
                // Reference codes are resolved against the current database during validation.
                ...Object.fromEntries(['groupCode', 'salesOwnerCode', 'accountingOwnerCode', 'documentOwnerCode', 'legalOwnerCode', 'managerOwnerCode'].map(key => [key, raw[key] ?? ''])),
            })
        }
        if (!rows.length) throw new BadRequestException('File chưa có dòng dữ liệu nào bên dưới dòng tiêu đề.')
        return rows
    }

    async validate(
        rows: CustomerImportRow[],
        db: Prisma.TransactionClient | PrismaService = this.prisma,
        kind: 'CUSTOMER' | 'SUPPLIER' = 'CUSTOMER',
        review?: { mapped: ImportField[] },
    ) {
        const [parties, groups, employees, merchantTypes] = await Promise.all([
            db.party.findMany({ select: { id: true, code: true, name: true, taxCode: true, deletedAt: true } }),
            db.customerGroup.findMany({ select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } }),
            db.employee.findMany({ where: { deletedAt: null }, select: { id: true, code: true, fullName: true }, orderBy: { code: 'asc' } }),
            db.merchantType.findMany({ select: { code: true, name: true, canSell: true, canBuy: true, isActive: true }, orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] }),
        ])
        const allowedMerchants = merchantTypes.filter(type => fitsKind(type, kind))
        for (const row of rows) {
            const raw = row.merchantRole
            if (!raw) continue
            const type = merchantOf(raw, merchantTypes)
            if (!type) row.errors.push(`Loại thương nhân không có trong danh mục: ${raw}. Chọn ${allowedMerchants.map(item => item.code).join(', ')}.`)
            else if (!type.isActive) row.errors.push(`Loại thương nhân ${type.code} đã ngưng dùng.`)
            else if (!fitsKind(type, kind)) row.errors.push(`Loại thương nhân ${type.code} không phù hợp với màn đang nhập (${kind === 'CUSTOMER' ? 'không bán cho loại này' : 'không mua của loại này'}).`)
            else { row.data.merchantRole = type.code; row.merchantRole = type.code }
        }
        const codes = new Map(parties.map(party => [normalizeCode(party.code), party]))
        const taxes = new Map(parties.filter(party => party.taxCode).map(party => [normalizeTax(party.taxCode!), party]))
        const bad = (row: CustomerImportRow, field: string) => { row.badFields = [...new Set([...(row.badFields ?? []), field])] }
        const matches = new Map<CustomerImportRow, Partial<Record<'code' | 'taxCode', typeof parties[number]>>>()
        for (const [key, normalize] of [['code', normalizeCode], ['taxCode', normalizeTax]] as const) {
            const seen = new Map<string, CustomerImportRow[]>()
            for (const row of rows) {
                if (!row[key]) continue
                const value = normalize(row[key])
                const group = seen.get(value) ?? []
                group.push(row)
                seen.set(value, group)
                const existing = (key === 'code' ? codes : taxes).get(value)
                if (existing) matches.set(row, { ...matches.get(row), [key]: existing })
            }
            for (const group of seen.values()) if (group.length > 1) {
                for (const row of group) { row.errors.push(`${fieldLabels[key]} trùng trong file tại các dòng ${group.map(item => item.rowNumber).join(', ')}.`); bad(row, key) }
            }
        }
        // Trùng hồ sơ có sẵn: báo lỗi, hoặc (người dùng chọn) cập nhật hồ sơ đó theo file.
        for (const [row, found] of matches) {
            row.existing = true
            const targets = [...new Map(Object.values(found).map(party => [party!.id, party!])).values()]
            if (!row.wantUpdate) {
                for (const key of ['code', 'taxCode'] as const) {
                    const existing = found[key]
                    if (!existing) continue
                    row.errors.push(`${fieldLabels[key]} đã tồn tại: ${existing.code} — ${existing.name}${existing.deletedAt ? ' (đã xóa, cần kiểm tra hồ sơ cũ)' : ''}.`)
                    bad(row, key)
                }
                continue
            }
            const target = targets[0]
            if (targets.length > 1) {
                row.errors.push(`Không cập nhật được: mã đối tác khớp ${found.code!.code} nhưng MST khớp ${found.taxCode!.code} (hai hồ sơ khác nhau).`)
                bad(row, 'code'); bad(row, 'taxCode')
            } else if (target.deletedAt) {
                row.errors.push(`Không cập nhật được: hồ sơ ${target.code} đã bị xóa.`)
            } else if (found.code && normalizeTax(target.taxCode ?? '') !== normalizeTax(row.taxCode)) {
                row.errors.push(`Không cập nhật được: mã ${target.code} đã có nhưng MST trong file (${row.taxCode}) khác MST hồ sơ (${target.taxCode ?? 'trống'}).`)
                bad(row, 'taxCode')
            } else {
                row.update = { id: target.id, code: target.code, name: target.name, changes: [] }
            }
        }
        // Nhận mã hoặc tên (tên chỉ khi không trùng), để file có sẵn ghi "Nguyễn Văn A" vẫn khớp được.
        const refLookup = (items: { id: string; code: string; name: string | null }[]) => {
            const map = new Map<string, { id: string; code: string }>()
            const nameCount = new Map<string, number>()
            for (const item of items) if (item.name) nameCount.set(fold(item.name), (nameCount.get(fold(item.name)) ?? 0) + 1)
            for (const item of items) if (item.name && nameCount.get(fold(item.name)) === 1) map.set(`name:${fold(item.name)}`, item)
            for (const item of items) map.set(`code:${normalizeCode(item.code)}`, item)
            return { get: (value: string) => map.get(`code:${normalizeCode(value)}`) ?? map.get(`name:${fold(value)}`) }
        }
        const groupLookup = refLookup(groups)
        const employeeLookup = refLookup(employees.map(item => ({ ...item, name: item.fullName })))
        const groupMap = { get: (value: string) => groupLookup.get(value)?.id }
        const employeeMap = { get: (value: string) => employeeLookup.get(value)?.id }
        const newGroups = new Map<string, string>()
        for (const row of rows) {
            row.newGroupCode = undefined
            const groupValue = (row as any).groupCode as string
            if (groupValue?.startsWith(NEW_GROUP_PREFIX)) {
                const code = normalizeCode(groupValue.slice(NEW_GROUP_PREFIX.length))
                const existing = groups.find(item => normalizeCode(item.code) === code)
                if (existing) row.data.groupId = existing.id
                else if (!code || code.length > 50) row.errors.push('Mã nhóm đối tác mới phải có từ 1 đến 50 ký tự.')
                else {
                    row.newGroupCode = code
                    if (!newGroups.has(code)) newGroups.set(code, (row.source.groupCode || code).slice(0, 255))
                }
            }
            for (const [source, target, lookup, label] of [
                ['groupCode', 'groupId', groupMap, 'Mã nhóm đối tác'],
                ['salesOwnerCode', 'salesOwnerEmpId', employeeMap, 'Mã NV kinh doanh'],
                ['accountingOwnerCode', 'accountingOwnerEmpId', employeeMap, 'Mã NV kế toán'],
                ['documentOwnerCode', 'documentOwnerEmpId', employeeMap, 'Mã NV chứng từ'],
                ['legalOwnerCode', 'legalOwnerEmpId', employeeMap, 'Mã NV pháp chế'],
                ['managerOwnerCode', 'managerOwnerEmpId', employeeMap, 'Mã người quản lý'],
            ] as const) {
                const value = (row as any)[source] as string
                if (!value || (source === 'groupCode' && value.startsWith(NEW_GROUP_PREFIX))) continue
                const id = lookup.get(value)
                if (!id) { row.errors.push(`${label} không tồn tại: ${value}.`); bad(row, source) }
                else row.data[target] = id
            }
        }
        await this.describeUpdates(rows.filter(row => row.update && !row.errors.length), db, kind)
        const report = { rows, total: rows.length, errorCount: rows.filter(row => row.errors.length).length, updateCount: rows.filter(row => row.update && !row.errors.length).length, newGroups: [...newGroups].map(([code, name]) => ({ code, name })) }
        if (!review) return { ...report, valueOptions: undefined }

        // Bảng chuẩn hóa: mỗi giá trị khác nhau trong file của từng cột tham chiếu, hệ thống hiểu thành gì.
        const employeeOptions = employees.map(item => ({ value: item.code, label: `${item.code} · ${item.fullName}` }))
        const fields: Record<ValueField, { options: ValueOption[]; resolve: (value: string) => string | null; blank?: string }> = {
            merchantRole: {
                options: allowedMerchants.map(type => ({ value: type.code, label: `${type.code} · ${type.name}` })),
                resolve: value => { const type = merchantOf(value, allowedMerchants); return type?.code ?? null },
            },
            partnerRoles: {
                options: Object.entries(SERVICE_ROLES).map(([label, value]) => ({ value, label })),
                resolve: value => Object.entries(SERVICE_ROLES).find(([label, key]) => fold(label) === fold(value) || key === normalizeCode(value))?.[1] ?? null,
            },
            groupCode: { options: groups.map(item => ({ value: item.code, label: item.name ? `${item.code} · ${item.name}` : item.code })), resolve: value => (value.startsWith(NEW_GROUP_PREFIX) ? value : groupLookup.get(value)?.code ?? null) },
            salesOwnerCode: { options: employeeOptions, resolve: value => employeeLookup.get(value)?.code ?? null },
            accountingOwnerCode: { options: employeeOptions, resolve: value => employeeLookup.get(value)?.code ?? null },
            documentOwnerCode: { options: employeeOptions, resolve: value => employeeLookup.get(value)?.code ?? null },
            legalOwnerCode: { options: employeeOptions, resolve: value => employeeLookup.get(value)?.code ?? null },
            managerOwnerCode: { options: employeeOptions, resolve: value => employeeLookup.get(value)?.code ?? null },
            ...Object.fromEntries(TEXT_FIELD_LIST.map(key => [key, { options: [], resolve: (value: string) => value }])) as unknown as Record<typeof TEXT_FIELD_LIST[number], { options: ValueOption[]; resolve: (value: string) => string | null }>,
            contactEmail: { options: [], resolve: value => (invalidEmailIn(value) ? null : normalizeEmailList(value)) },
            status: {
                options: Object.entries(STATUSES).map(([label, value]) => ({ value, label })),
                resolve: value => STATUSES[value as keyof typeof STATUSES] ?? Object.values(CustomerStatus).find(item => item === value) ?? Object.entries(STATUSES).find(([label]) => fold(label) === fold(value))?.[1] ?? null,
                blank: CustomerStatus.Active,
            },
        }
        for (const row of rows) {
            row.resolved = Object.fromEntries(VALUE_FIELDS.map(key => {
                const value = row.values[key] ?? ''
                // Ô đang gây lỗi (trùng, thiếu bắt buộc, không khớp) tô đỏ để sửa đúng chỗ.
                if (row.badFields?.includes(key) || (!value && REQUIRED_FIELDS.includes(key as ImportField))) return [key, null]
                if (!value) return [key, fields[key].blank ?? '']
                if (key !== 'partnerRoles') return [key, fields[key].resolve(value)]
                const codes = splitRoles(value).map(token => fields[key].resolve(token))
                return [key, codes.some(code => code === null) ? null : codes.join(';')]
            }))
        }
        const valueOptions = VALUE_FIELDS.map(key => ({ key, label: fieldLabels[key], mapped: review.mapped.includes(key), multi: key === 'partnerRoles', text: TEXT_FIELDS.includes(key), unique: UNIQUE_FIELDS.includes(key), options: fields[key].options }))
        return { ...report, valueOptions }
    }

    /**
     * Dữ liệu cập nhật hồ sơ cũ từ một dòng file: chỉ các ô có giá trị (ô trống = giữ nguyên hồ sơ),
     * không đổi mã, MST, vai trò dịch vụ, tài khoản ngân hàng; thêm vai trò của màn đang nhập nếu chưa có.
     */
    private updateDtoOf(row: CustomerImportRow, kind: 'CUSTOMER' | 'SUPPLIER'): UpdateCustomerDto {
        const given = (field: string) => Boolean(row.values[field])
        const data = row.data
        return {
            name: data.name, billingAddress: data.billingAddress,
            ...(given('shippingAddress') && { shippingAddress: data.shippingAddress }),
            ...(given('contactEmail') && { contactEmail: data.contactEmail }),
            ...(given('contactPhone') && { contactPhone: data.contactPhone }),
            ...(given('note') && { note: data.note }),
            ...(given('status') && { status: data.status }),
            ...(data.groupId && { groupId: data.groupId }),
            ...(data.salesOwnerEmpId && { salesOwnerEmpId: data.salesOwnerEmpId }),
            ...(data.accountingOwnerEmpId && { accountingOwnerEmpId: data.accountingOwnerEmpId }),
            ...(data.documentOwnerEmpId && { documentOwnerEmpId: data.documentOwnerEmpId }),
            ...(data.legalOwnerEmpId && { legalOwnerEmpId: data.legalOwnerEmpId }),
            ...(data.managerOwnerEmpId && { managerOwnerEmpId: data.managerOwnerEmpId }),
            ...(data.merchantRole && { merchantRole: data.merchantRole, merchantEffectiveFrom: data.merchantEffectiveFrom }),
            ...(kind === 'CUSTOMER' ? { isCustomer: true } : { isSupplier: true }),
        }
    }

    /** Ghi vào row.update.changes các thông tin sẽ đổi so với hồ sơ hiện tại. */
    private async describeUpdates(rows: CustomerImportRow[], db: Prisma.TransactionClient | PrismaService, kind: 'CUSTOMER' | 'SUPPLIER') {
        if (!rows.length) return
        const parties = await db.party.findMany({
            where: { id: { in: rows.map(row => row.update!.id) } },
            select: {
                id: true, name: true, billingAddress: true, shippingAddress: true, contactEmail: true, contactPhone: true, note: true, status: true, groupId: true,
                salesOwnerEmpId: true, accountingOwnerEmpId: true, documentOwnerEmpId: true, legalOwnerEmpId: true, managerOwnerEmpId: true,
                roles: { where: { validTo: null }, select: PARTY_ROLE_SELECT },
            },
        })
        const byId = new Map(parties.map(party => [party.id, party]))
        const labels: Record<string, string> = {
            name: 'tên', billingAddress: 'địa chỉ HĐ', shippingAddress: 'địa chỉ giao hàng', contactEmail: 'email', contactPhone: 'điện thoại', note: 'ghi chú', status: 'trạng thái',
            groupId: 'nhóm', salesOwnerEmpId: 'NV kinh doanh', accountingOwnerEmpId: 'NV kế toán', documentOwnerEmpId: 'NV chứng từ', legalOwnerEmpId: 'NV pháp chế', managerOwnerEmpId: 'người quản lý',
        }
        for (const row of rows) {
            const party = byId.get(row.update!.id)
            if (!party) continue
            const next = this.updateDtoOf(row, kind) as Record<string, unknown>
            const changes = Object.keys(labels).filter(key => next[key] !== undefined && (next[key] ?? null) !== ((party as Record<string, unknown>)[key] ?? null)).map(key => labels[key])
            if (next.merchantRole && next.merchantRole !== merchantCodeOf(party.roles)) changes.push('loại thương nhân')
            const role = kind === 'CUSTOMER' ? PartyRoleType.CUSTOMER : PartyRoleType.SUPPLIER
            if (!party.roles.some(item => item.role === role)) changes.push(kind === 'CUSTOMER' ? 'thêm vai trò khách hàng' : 'thêm vai trò nhà cung cấp')
            row.update!.changes = changes
        }
    }

    preview(buffer: Buffer, kind: 'CUSTOMER' | 'SUPPLIER', layout?: CustomerImportLayout) {
        const rows = this.parse(buffer, kind, layout)
        const mapped = Object.keys(layout?.mapping ? Object.fromEntries(Object.entries(layout.mapping).filter(([, column]) => column != null)) : this.layoutOf(buffer, layout).mapping) as ImportField[]
        return this.validate(rows, this.prisma, kind, { mapped })
    }

    async import(buffer: Buffer, kind: 'CUSTOMER' | 'SUPPLIER', layout?: CustomerImportLayout) {
        const rows = this.parse(buffer, kind, layout)
        return this.prisma.$transaction(async tx => {
            await this.customers.lockPartyWrites(tx)
            const report = await this.validate(rows, tx, kind)
            if (report.errorCount && !layout?.onlyValid) throw new BadRequestException({ code: 'CUSTOMER_IMPORT_INVALID', message: 'File còn lỗi. Chưa lưu dòng nào; vui lòng sửa hết lỗi rồi nhập lại.', details: report })
            // Lưu riêng dòng hợp lệ: dòng lỗi không lưu, giữ lại trên bảng để sửa tiếp.
            const saving = rows.filter(row => !row.errors.length)
            if (!saving.length) throw new BadRequestException({ code: 'CUSTOMER_IMPORT_INVALID', message: 'Chưa có dòng hợp lệ nào để lưu.', details: report })
            const creating = saving.filter(row => !row.update)
            const updating = saving.filter(row => row.update)
            const neededGroups = new Set(saving.map(row => row.newGroupCode).filter(Boolean))
            const groupsToCreate = report.newGroups.filter(group => neededGroups.has(group.code))
            // Nhóm mới chọn ở bước chuẩn hóa: tạo trong cùng giao dịch, lỗi thì hủy cùng khách hàng.
            const createdGroups = new Map<string, string>()
            for (const group of groupsToCreate) {
                const created = await tx.customerGroup.create({ data: { code: group.code, name: group.name }, select: { id: true } })
                createdGroups.set(group.code, created.id)
            }
            for (const row of saving) if (row.newGroupCode) row.data.groupId = createdGroups.get(row.newGroupCode)
            // Reserve all explicit codes before generating any automatic ones.
            const reserved = new Set(rows.map(row => normalizeCode(row.code)))
            // Cập nhật hồ sơ cũ trước: chỉ ghi các ô file có giá trị, không xóa dữ liệu sẵn có.
            for (const row of updating) {
                try {
                    await this.customers.updateInTransaction(row.update!.id, this.updateDtoOf(row, kind), tx, null, 'IMPORT')
                } catch (error) {
                    row.errors.push(error instanceof BadRequestException ? error.message : 'Không cập nhật được hồ sơ này. Vui lòng kiểm tra dữ liệu và thử lại.')
                    throw new BadRequestException({
                        code: 'CUSTOMER_IMPORT_INVALID',
                        message: `Không cập nhật được dòng ${row.rowNumber} (${row.update!.code}). Toàn bộ lần lưu đã được hủy, chưa lưu dòng nào.`,
                        details: { ...report, errorCount: report.errorCount + 1 },
                    })
                }
            }
            let nextCode = (await this.customers.generateCode(tx)).code
            const prefix = nextCode.slice(0, 7)
            let sequence = BigInt(nextCode.slice(7))
            for (const row of creating) {
                if (!row.data.code) {
                    do { nextCode = `${prefix}${String(sequence++).padStart(4, '0')}` } while (reserved.has(normalizeCode(nextCode)))
                    if (nextCode.length > 50) throw new BadRequestException('Không thể tự sinh mã trong giới hạn 50 ký tự. Vui lòng nhập mã đối tác thủ công; chưa lưu dòng nào.')
                    row.data.code = nextCode
                    reserved.add(normalizeCode(nextCode))
                }
                try {
                    await this.customers.createInTransaction(row.data, tx, { source: 'IMPORT' })
                } catch (error) {
                    row.errors.push(error instanceof BadRequestException ? error.message : 'Không lưu được dòng này. Vui lòng kiểm tra dữ liệu và thử lại.')
                    throw new BadRequestException({
                        code: 'CUSTOMER_IMPORT_INVALID',
                        message: `Không lưu được dòng ${row.rowNumber}. Toàn bộ file đã được hủy, chưa lưu dòng nào.`,
                        details: { ...report, errorCount: report.errorCount + 1 },
                    })
                }
            }
            return { imported: creating.length, updated: updating.length, skipped: rows.length - saving.length, savedRows: saving.map(row => row.rowNumber), createdGroups: groupsToCreate.map(group => group.code) }
        }, { timeout: 120_000, maxWait: 15_000 })
    }

    async template(kind: 'CUSTOMER' | 'SUPPLIER') {
        const merchantTypes = await this.prisma.merchantType.findMany({ orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] })
        const workbook = new ExcelJS.Workbook()
        const sheet = workbook.addWorksheet('Nhập liệu', { views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }] })
        sheet.columns = IMPORT_COLUMNS.map(([key, header, width]) => ({ key, header, width, style: { numFmt: '@', alignment: { vertical: 'top', wrapText: true } } }))
        sheet.getRow(1).height = 34
        sheet.getRow(1).eachCell(cell => {
            cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF175D75' } }
        })
        for (let r = 2; r <= MAX_ROWS + 1; r++) {
            for (const [field, values] of [
                ['merchantRole', merchantTypes.filter(type => fitsKind(type, kind)).map(type => type.code)],
                ['partnerRoles', Object.keys(SERVICE_ROLES)], ['status', Object.keys(STATUSES)],
            ] as const) {
                sheet.getCell(r, IMPORT_COLUMNS.findIndex(([key]) => key === field) + 1).dataValidation = {
                    type: 'list', allowBlank: true, formulae: [`"${values.join(',')}"`], showErrorMessage: true,
                    errorStyle: field === 'partnerRoles' ? 'warning' : 'stop',
                    errorTitle: 'Giá trị không hợp lệ', error: 'Hãy chọn giá trị trong danh sách; xem sheet Hướng dẫn.',
                }
            }
        }
        sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: IMPORT_COLUMNS.length } }
        const help = workbook.addWorksheet('Hướng dẫn')
        help.columns = [{ width: 29 }, { width: 105 }]
        const notes = [
            ['NỘI DUNG', `MẪU NHẬP ${kind === 'CUSTOMER' ? 'KHÁCH HÀNG' : 'NHÀ CUNG CẤP'}`],
            ['Cách sử dụng', 'Điền dữ liệu từ dòng 2 ở sheet Nhập liệu. Giữ nguyên tiêu đề dòng 1. Không nhập dữ liệu ví dụ bên dưới vào sheet Nhập liệu.'],
            ['Bắt buộc (*)', 'Tên đối tác, mã số thuế và địa chỉ xuất hóa đơn bắt buộc với mọi đối tác. Có thể lưu trước các dòng hợp lệ; dòng lỗi giữ lại trên màn nhập để sửa tiếp (VD email) rồi lưu nốt.'],
            ['Mã đối tác', 'Để trống để hệ thống tự sinh, hoặc nhập mã chưa tồn tại. Mã và MST được kiểm tra trùng trên cả khách hàng và nhà cung cấp, kể cả hồ sơ đã xóa. Không ghi đè hồ sơ có sẵn.'],
            ['Khách đã có', 'Dòng trùng mã hoặc MST với hồ sơ có sẵn: trên màn nhập chọn Bỏ, hoặc Cập nhật hồ sơ cũ theo file (chỉ ghi ô có giá trị, ô trống giữ nguyên; không đổi mã, MST, tài khoản ngân hàng).'],
            ['Giữ số 0 đầu', 'Các cột đã định dạng Text. Mã đối tác, MST, điện thoại và số tài khoản phải là văn bản. Khi sao chép, dán giá trị và giữ định dạng đích. Không dùng công thức.'],
            ['Email', 'Nhiều email trong một ô thì ngăn bằng dấu chấm phẩy, VD: ketoan@abc.vn; giamdoc@abc.vn. Hóa đơn điện tử gửi tới email đầu tiên.'],
            ['Loại thương nhân', `Theo danh mục Loại thương nhân. Màn này nhận: ${merchantTypes.filter(type => fitsKind(type, kind)).map(type => `${type.code}: ${type.name}`).join('; ')}. Để trống với đối tác dịch vụ.`],
            ['Áp dụng từ ngày', 'Nhập dd/mm/yyyy hoặc yyyy-mm-dd khi có loại thương nhân. Bỏ trống = ngày nhập; nếu cần dùng cho chứng từ cũ, nhập ngày bắt đầu phù hợp.'],
            ['Vai trò dịch vụ', 'Chọn trong danh sách. Nếu có nhiều vai trò, nhập các mã ngăn cách bằng dấu chấm phẩy. Bỏ trống vẫn được gán vai trò khách hàng/NCC theo màn đang nhập.'],
            ...Object.entries(SERVICE_ROLES).map(([label, value]) => [label, value]),
            ['Nhóm / người phụ trách', 'Nhập mã nhóm và mã nhân viên đã có trong hệ thống; không nhập tên hoặc ID. Không biết mã thì để trống và bổ sung sau.'],
            ['Tài khoản ngân hàng', 'Không bắt buộc. Nếu khai phải đủ ngân hàng, số tài khoản, tên chủ tài khoản; tài khoản này được đặt mặc định. Có thể bổ sung tài khoản khác sau khi nhập.'],
            ['Trạng thái', 'Bỏ trống = Đang hoạt động.'],
            ['Giới hạn', `Tối đa ${MAX_ROWS} dòng dữ liệu, file .xlsx/.xls tối đa 5 MB. Dòng trống được bỏ qua; lỗi luôn hiển thị số dòng thực tế trong Excel.`],
            ['VÍ DỤ — chỉ tham khảo', 'Mã đối tác: KH_VIDU | Tên: Công ty Ví dụ | MST: 0123456789 | Địa chỉ: 123 Đường Ví dụ | Điện thoại: 0901234567'],
        ]
        notes.forEach((values, index) => {
            const row = help.addRow(values)
            row.height = index === 0 ? 30 : 48
            row.alignment = { wrapText: true, vertical: 'top' }
            row.getCell(1).font = { bold: true }
        })
        help.getRow(1).font = { bold: true, color: { argb: 'FF175D75' } }
        return workbook.xlsx.writeBuffer()
    }
}
