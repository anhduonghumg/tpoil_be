import { BadRequestException, Injectable } from '@nestjs/common'
import { CustomerStatus, PartyRoleType, PartyType, Prisma } from '@prisma/client'
import { plainToInstance } from 'class-transformer'
import { validateSync, ValidationError } from 'class-validator'
import ExcelJS from 'exceljs'
import * as XLSX from 'xlsx'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { CustomersService } from './customers.service'
import { CreateCustomerDto } from './dto/create-customer.dto'

export const IMPORT_COLUMNS = [
    ['code', 'Mã đối tác', 22], ['name', 'Tên đối tác *', 42], ['taxCode', 'Mã số thuế *', 23],
    ['billingAddress', 'Địa chỉ xuất hóa đơn *', 55], ['shippingAddress', 'Địa chỉ giao hàng', 40],
    ['contactEmail', 'Email', 30], ['contactPhone', 'Điện thoại', 22],
    ['merchantRole', 'Loại thương nhân', 24], ['merchantEffectiveFrom', 'Áp dụng từ ngày', 22],
    ['partnerRoles', 'Vai trò dịch vụ', 28], ['groupCode', 'Mã nhóm đối tác', 23],
    ['salesOwnerCode', 'Mã NV kinh doanh', 23], ['accountingOwnerCode', 'Mã NV kế toán', 23],
    ['documentOwnerCode', 'Mã NV chứng từ', 23], ['legalOwnerCode', 'Mã NV pháp chế', 23],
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
const MERCHANTS = { TNPP: 'Thương nhân phân phối', TNDM: 'Thương nhân đầu mối', TNDL: 'Thương nhân đại lý' }
const STATUSES = { 'Đang hoạt động': CustomerStatus.Active, 'Ngừng hoạt động': CustomerStatus.Inactive, 'Danh sách đen': CustomerStatus.Blacklisted }
const normalizeHeader = (value: string) => value.replace(/\*/g, '').trim().toLocaleLowerCase('vi')
const normalizeCode = (value: string) => value.trim().toUpperCase()
const normalizeTax = (value: string) => value.replace(/[\s-]/g, '').toUpperCase()
const fieldLabels = Object.fromEntries(IMPORT_COLUMNS.map(([key, label]) => [key, label.replace(' *', '')]))
Object.assign(fieldLabels, { bankAccounts: 'Tài khoản ngân hàng', bankName: 'Ngân hàng', bankCode: 'Mã ngân hàng', accountNo: 'Số tài khoản', accountName: 'Tên chủ tài khoản' })
const MAX_ROWS = 500

export type CustomerImportRow = {
    rowNumber: number
    code: string
    name: string
    taxCode: string
    billingAddress: string
    merchantRole: string
    errors: string[]
    data: CreateCustomerDto
}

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

    parse(buffer: Buffer, kind: 'CUSTOMER' | 'SUPPLIER'): CustomerImportRow[] {
        let workbook: XLSX.WorkBook
        try { workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, sheetRows: MAX_ROWS + 2 }) }
        catch { throw new BadRequestException('Không đọc được file Excel. Vui lòng sử dụng mẫu .xlsx hoặc .xls.') }
        const sheet = workbook.Sheets['Nhập liệu'] ?? workbook.Sheets[workbook.SheetNames[0]]
        if (!sheet?.['!ref']) throw new BadRequestException('File Excel không có dữ liệu.')
        const range = XLSX.utils.decode_range(sheet['!ref'])
        const fullRange = XLSX.utils.decode_range(String(sheet['!fullref'] ?? sheet['!ref']))
        if (fullRange.e.r > MAX_ROWS) throw new BadRequestException(`Mỗi file tối đa ${MAX_ROWS} dòng dữ liệu. Hãy chia nhỏ file.`)
        if (range.e.c > 100) throw new BadRequestException('File có quá nhiều cột. Vui lòng sử dụng mẫu của hệ thống.')
        const columns = new Map<string, number>()
        for (let c = 0; c <= range.e.c; c++) {
            const title = normalizeHeader(String(sheet[XLSX.utils.encode_cell({ r: 0, c })]?.v ?? ''))
            const field = IMPORT_COLUMNS.find(([key, label]) => title === normalizeHeader(label) || title === key.toLowerCase())?.[0]
            if (field) {
                if (columns.has(field)) throw new BadRequestException(`Cột ${fieldLabels[field]} bị lặp lại.`)
                columns.set(field, c)
            } else if (title) throw new BadRequestException(`Cột không được hỗ trợ: ${title}. Vui lòng giữ đúng tiêu đề trong file mẫu.`)
        }
        for (const key of ['name', 'taxCode', 'billingAddress']) {
            if (!columns.has(key)) throw new BadRequestException(`Thiếu cột bắt buộc: ${fieldLabels[key]}. Tiêu đề phải ở dòng 1.`)
        }
        const rows: CustomerImportRow[] = []
        for (let r = 1; r <= range.e.r; r++) {
            const errors: string[] = []
            const cells = Object.fromEntries([...columns].map(([key, c]) => [key, sheet[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined]))
            const raw = Object.fromEntries(Object.entries(cells).map(([key, cell]) => [key, cell?.v == null ? '' : String(cell.v).trim()]))
            if (Object.values(raw).every(value => !value)) continue
            for (const [key, cell] of Object.entries(cells)) {
                if (cell?.f) errors.push(`${fieldLabels[key]}: không chấp nhận công thức; hãy dán giá trị.`)
                if (['code', 'taxCode', 'contactPhone', 'accountNo'].includes(key) && cell?.v != null && typeof cell.v !== 'string') {
                    errors.push(`${fieldLabels[key]}: cần định dạng Văn bản (Text) để giữ nguyên số 0 đầu; hãy kiểm tra và nhập lại giá trị.`)
                }
            }
            const merchant = raw.merchantRole ? (Object.entries(MERCHANTS).find(([key, label]) => normalizeCode(raw.merchantRole) === key || normalizeHeader(raw.merchantRole) === normalizeHeader(label))?.[0] ?? 'INVALID') : undefined
            if (merchant === 'INVALID') errors.push('Loại thương nhân: chỉ chọn TNPP, TNDM hoặc TNDL.')
            if ((kind === 'CUSTOMER' && merchant === 'TNDM') || (kind === 'SUPPLIER' && merchant === 'TNDL')) errors.push('Loại thương nhân không phù hợp với màn đang nhập. TNPP có thể xuất hiện ở cả hai màn.')
            const roles = (raw.partnerRoles ?? '').split(/[;,\n]/).map(value => value.trim()).filter(Boolean).map(value => {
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
                contactPhone: raw.contactPhone || undefined, merchantRole: merchant,
                merchantEffectiveFrom: date, partnerRoles: [...new Set(roles)], partyType: kind as PartyType,
                bankAccounts: bankValues.some(Boolean) ? [{ bankName: raw.bankName, bankCode: raw.bankCode || undefined, accountNo: raw.accountNo, accountName: raw.accountName, isDefault: true }] : undefined,
                status, note: raw.note || undefined,
            })
            errors.push(...dtoErrors(validateSync(data)))
            rows.push({ rowNumber: r + 1, code: data.code ?? '', name: data.name ?? '', taxCode: data.taxCode ?? '', billingAddress: data.billingAddress ?? '', merchantRole: merchant ?? '', errors: [...new Set(errors)], data,
                // Reference codes are resolved against the current database during validation.
                ...Object.fromEntries(['groupCode', 'salesOwnerCode', 'accountingOwnerCode', 'documentOwnerCode', 'legalOwnerCode'].map(key => [key, raw[key] ?? ''])),
            })
        }
        if (!rows.length) throw new BadRequestException('File chưa có dòng dữ liệu nào. Hãy điền thông tin vào sheet Nhập liệu.')
        return rows
    }

    async validate(rows: CustomerImportRow[], db: Prisma.TransactionClient | PrismaService = this.prisma) {
        const [parties, groups, employees] = await Promise.all([
            db.party.findMany({ select: { id: true, code: true, name: true, taxCode: true, deletedAt: true } }),
            db.customerGroup.findMany({ select: { id: true, code: true } }),
            db.employee.findMany({ where: { deletedAt: null }, select: { id: true, code: true } }),
        ])
        const codes = new Map(parties.map(party => [normalizeCode(party.code), party]))
        const taxes = new Map(parties.filter(party => party.taxCode).map(party => [normalizeTax(party.taxCode!), party]))
        for (const [key, normalize] of [['code', normalizeCode], ['taxCode', normalizeTax]] as const) {
            const seen = new Map<string, CustomerImportRow[]>()
            for (const row of rows) {
                if (!row[key]) continue
                const value = normalize(row[key])
                const group = seen.get(value) ?? []
                group.push(row)
                seen.set(value, group)
                const existing = (key === 'code' ? codes : taxes).get(value)
                if (existing) row.errors.push(`${fieldLabels[key]} đã tồn tại: ${existing.code} — ${existing.name}${existing.deletedAt ? ' (đã xóa, cần kiểm tra hồ sơ cũ)' : ''}.`)
            }
            for (const group of seen.values()) if (group.length > 1) {
                for (const row of group) row.errors.push(`${fieldLabels[key]} trùng trong file tại các dòng ${group.map(item => item.rowNumber).join(', ')}.`)
            }
        }
        const groupMap = new Map(groups.map(item => [normalizeCode(item.code), item.id]))
        const employeeMap = new Map(employees.map(item => [normalizeCode(item.code), item.id]))
        for (const row of rows) {
            for (const [source, target, lookup, label] of [
                ['groupCode', 'groupId', groupMap, 'Mã nhóm đối tác'],
                ['salesOwnerCode', 'salesOwnerEmpId', employeeMap, 'Mã NV kinh doanh'],
                ['accountingOwnerCode', 'accountingOwnerEmpId', employeeMap, 'Mã NV kế toán'],
                ['documentOwnerCode', 'documentOwnerEmpId', employeeMap, 'Mã NV chứng từ'],
                ['legalOwnerCode', 'legalOwnerEmpId', employeeMap, 'Mã NV pháp chế'],
            ] as const) {
                const value = (row as any)[source] as string
                if (!value) continue
                const id = lookup.get(normalizeCode(value))
                if (!id) row.errors.push(`${label} không tồn tại: ${value}.`)
                else row.data[target] = id
            }
        }
        return { rows, total: rows.length, errorCount: rows.filter(row => row.errors.length).length }
    }

    preview(buffer: Buffer, kind: 'CUSTOMER' | 'SUPPLIER') { return this.validate(this.parse(buffer, kind)) }

    async import(buffer: Buffer, kind: 'CUSTOMER' | 'SUPPLIER') {
        const rows = this.parse(buffer, kind)
        return this.prisma.$transaction(async tx => {
            await this.customers.lockPartyWrites(tx)
            const report = await this.validate(rows, tx)
            if (report.errorCount) throw new BadRequestException({ code: 'CUSTOMER_IMPORT_INVALID', message: 'File còn lỗi. Chưa lưu dòng nào; vui lòng sửa hết lỗi rồi nhập lại.', details: report })
            // Reserve all explicit codes before generating any automatic ones.
            const reserved = new Set(rows.map(row => normalizeCode(row.code)))
            let nextCode = (await this.customers.generateCode(tx)).code
            const prefix = nextCode.slice(0, 7)
            let sequence = BigInt(nextCode.slice(7))
            for (const row of rows) {
                if (!row.data.code) {
                    do { nextCode = `${prefix}${String(sequence++).padStart(4, '0')}` } while (reserved.has(normalizeCode(nextCode)))
                    if (nextCode.length > 50) throw new BadRequestException('Không thể tự sinh mã trong giới hạn 50 ký tự. Vui lòng nhập mã đối tác thủ công; chưa lưu dòng nào.')
                    row.data.code = nextCode
                    reserved.add(normalizeCode(nextCode))
                }
                try {
                    await this.customers.createInTransaction(row.data, tx)
                } catch (error) {
                    row.errors.push(error instanceof BadRequestException ? error.message : 'Không lưu được dòng này. Vui lòng kiểm tra dữ liệu và thử lại.')
                    throw new BadRequestException({
                        code: 'CUSTOMER_IMPORT_INVALID',
                        message: `Không lưu được dòng ${row.rowNumber}. Toàn bộ file đã được hủy, chưa lưu dòng nào.`,
                        details: { ...report, errorCount: 1 },
                    })
                }
            }
            return { imported: rows.length }
        }, { timeout: 120_000, maxWait: 15_000 })
    }

    async template(kind: 'CUSTOMER' | 'SUPPLIER') {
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
                ['merchantRole', kind === 'CUSTOMER' ? ['TNPP', 'TNDL'] : ['TNPP', 'TNDM']],
                ['partnerRoles', Object.keys(SERVICE_ROLES)], ['status', Object.keys(STATUSES)],
            ] as const) {
                sheet.getCell(r, IMPORT_COLUMNS.findIndex(([key]) => key === field) + 1).dataValidation = {
                    type: 'list', allowBlank: true, formulae: [`"${values.join(',')}"`], showErrorMessage: true,
                    errorStyle: field === 'partnerRoles' ? 'warning' : 'stop',
                    errorTitle: 'Giá trị không hợp lệ', error: 'Hãy chọn giá trị trong danh sách; xem sheet Hướng dẫn.',
                }
            }
        }
        sheet.autoFilter = 'A1:U1'
        const help = workbook.addWorksheet('Hướng dẫn')
        help.columns = [{ width: 29 }, { width: 105 }]
        const notes = [
            ['NỘI DUNG', `MẪU NHẬP ${kind === 'CUSTOMER' ? 'KHÁCH HÀNG' : 'NHÀ CUNG CẤP'}`],
            ['Cách sử dụng', 'Điền dữ liệu từ dòng 2 ở sheet Nhập liệu. Giữ nguyên tiêu đề dòng 1. Không nhập dữ liệu ví dụ bên dưới vào sheet Nhập liệu.'],
            ['Bắt buộc (*)', 'Tên đối tác, mã số thuế và địa chỉ xuất hóa đơn bắt buộc với mọi đối tác. File phải hết lỗi mới được nhập; có lỗi thì không lưu dòng nào.'],
            ['Mã đối tác', 'Để trống để hệ thống tự sinh, hoặc nhập mã chưa tồn tại. Mã và MST được kiểm tra trùng trên cả khách hàng và nhà cung cấp, kể cả hồ sơ đã xóa. Không ghi đè hồ sơ có sẵn.'],
            ['Giữ số 0 đầu', 'Các cột đã định dạng Text. Mã đối tác, MST, điện thoại và số tài khoản phải là văn bản. Khi sao chép, dán giá trị và giữ định dạng đích. Không dùng công thức.'],
            ['Loại thương nhân', 'TNPP: Thương nhân phân phối (khách hàng và NCC); TNDL: Thương nhân đại lý (khách hàng); TNDM: Thương nhân đầu mối (NCC). Để trống với đối tác dịch vụ.'],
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
