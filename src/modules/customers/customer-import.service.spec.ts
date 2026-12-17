import { BadRequestException } from '@nestjs/common'
import { plainToInstance } from 'class-transformer'
import { validateSync } from 'class-validator'
import ExcelJS from 'exceljs'
import * as XLSX from 'xlsx'
import { CustomerImportService, IMPORT_COLUMNS, NEW_GROUP_PREFIX } from './customer-import.service'
import { CreateCustomerDto } from './dto/create-customer.dto'

function file(rows: Record<string, unknown>[], blankAfterHeader = false) {
    const sheet = XLSX.utils.aoa_to_sheet([
        IMPORT_COLUMNS.map(([, title]) => title),
        ...(blankAfterHeader ? [[]] : []),
        ...rows.map(row => IMPORT_COLUMNS.map(([key]) => row[key] ?? '')),
    ])
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, sheet, 'Nhập liệu')
    return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}
const MERCHANT_TYPES = [
    { code: 'TNPP', name: 'Thương nhân phân phối', canSell: true, canBuy: true, isActive: true },
    { code: 'TNDM', name: 'Thương nhân đầu mối', canSell: false, canBuy: true, isActive: true },
    { code: 'TNDL', name: 'Thương nhân đại lý', canSell: true, canBuy: false, isActive: true },
    { code: 'MBTTBB', name: 'Mua bán trực tiếp bán buôn', canSell: true, canBuy: false, isActive: true },
    { code: 'MBTTBL', name: 'Mua bán trực tiếp bán lẻ', canSell: true, canBuy: false, isActive: true },
]
const valid = (overrides: Record<string, unknown> = {}) => ({ name: ' Công ty thử nghiệm ', taxCode: '0123456789', billingAddress: '123 Đường thử nghiệm', ...overrides })

describe('Customer Excel import', () => {
    function setup(parties: any[] = []) {
        const db: any = {
            party: { findMany: jest.fn().mockResolvedValue(parties) },
            customerGroup: { findMany: jest.fn().mockResolvedValue([{ id: 'group-1', code: 'NHOM01' }]), create: jest.fn().mockResolvedValue({ id: 'group-new' }) },
            employee: { findMany: jest.fn().mockResolvedValue([{ id: 'emp-1', code: 'NV01' }]) },
            merchantType: { findMany: jest.fn().mockResolvedValue(MERCHANT_TYPES) },
        }
        db.$transaction = jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db))
        const customers: any = {
            lockPartyWrites: jest.fn().mockResolvedValue(undefined),
            generateCode: jest.fn().mockResolvedValue({ code: 'C2026110001' }),
            createInTransaction: jest.fn().mockResolvedValue({ id: 'new' }),
        }
        return { service: new CustomerImportService(db, customers), db, customers }
    }

    it('requires the same three nonblank fields in the manual DTO', () => {
        const dto = plainToInstance(CreateCustomerDto, { name: '  ', taxCode: ' - ', billingAddress: ' ' })
        expect(validateSync(dto).map(error => error.property)).toEqual(expect.arrayContaining(['name', 'taxCode', 'billingAddress']))
        expect(validateSync(plainToInstance(CreateCustomerDto, valid()))).toHaveLength(0)
    })

    it('keeps actual Excel line numbers and leading zeroes, and trims names', async () => {
        const { service } = setup()
        const result = await service.preview(file([valid({ contactPhone: '0901234567', code: 'KH01' })], true), 'CUSTOMER')
        expect(result.errorCount).toBe(0)
        expect(result.rows[0]).toMatchObject({ rowNumber: 3, name: 'Công ty thử nghiệm', taxCode: '0123456789', data: { contactPhone: '0901234567', partyType: 'CUSTOMER' } })
    })

    it('rejects numeric identity columns instead of guessing lost digits', async () => {
        const { service } = setup()
        const report = await service.preview(file([valid({ taxCode: 123456789, contactPhone: 901234567, accountNo: 1234, bankName: 'ABC', accountName: 'CTY' })]), 'SUPPLIER')
        expect(report.errorCount).toBe(1)
        expect(report.rows[0].errors.join(' ')).toContain('Văn bản (Text)')
    })

    it('marks every duplicate file row and checks the shared party catalogue including deleted records', async () => {
        const { service } = setup([{ id: 'old', code: 'kh01', taxCode: '012-3456789', name: 'Đối tác cũ', deletedAt: new Date() }])
        const report = await service.preview(file([valid({ code: 'KH01' }), valid({ code: 'kh01', taxCode: '012-3456789' })]), 'SUPPLIER')
        expect(report.errorCount).toBe(2)
        for (const row of report.rows) {
            expect(row.errors.join(' ')).toContain('dòng 2, 3')
            expect(row.errors.join(' ')).toContain('Đối tác cũ')
        }
    })

    it('rejects missing fields, bad email/date/merchant/status, incomplete bank and unknown references', async () => {
        const { service } = setup()
        const report = await service.preview(file([valid({ name: '', billingAddress: '', contactEmail: 'bad-email', merchantRole: 'TNDM', merchantEffectiveFrom: '31/02/2026', status: 'UNKNOWN', bankName: 'ABC', groupCode: 'NO', salesOwnerCode: 'NO' })]), 'CUSTOMER')
        const messages = report.rows[0].errors.join(' ')
        for (const expected of ['Tên đối tác', 'Địa chỉ xuất hóa đơn', 'Email', 'Áp dụng từ ngày', 'không phù hợp', 'Trạng thái', 'Tài khoản ngân hàng', 'Mã nhóm đối tác', 'Mã NV kinh doanh']) expect(messages).toContain(expected)
    })

    it('resolves reference codes, service roles and merchant dates', async () => {
        const { service } = setup()
        const report = await service.preview(file([valid({ merchantRole: 'TNPP', merchantEffectiveFrom: '01/01/2026', partnerRoles: 'ROAD_CARRIER;Bảo hiểm', groupCode: 'nhom01', accountingOwnerCode: 'nv01', bankName: 'ABC', accountNo: '00123', accountName: 'CTY' })]), 'SUPPLIER')
        expect(report.errorCount).toBe(0)
        expect(report.rows[0].data).toMatchObject({ merchantRole: 'TNPP', merchantEffectiveFrom: '2026-01-01', partnerRoles: ['ROAD_CARRIER', 'INSURER'], groupId: 'group-1', accountingOwnerEmpId: 'emp-1', bankAccounts: [{ accountNo: '00123' }] })
    })

    it('checks merchant types against the catalogue and the screen direction', async () => {
        const { service, db } = setup()
        db.merchantType.findMany.mockResolvedValue([...MERCHANT_TYPES, { code: 'CU', name: 'Loại cũ', canSell: true, canBuy: false, isActive: false }])
        const report = await service.preview(file([
            valid({ merchantRole: 'Bán lẻ', taxCode: '0100000001' }),
            valid({ merchantRole: 'tndm', taxCode: '0100000002' }),
            valid({ merchantRole: 'XYZ', taxCode: '0100000003' }),
            valid({ merchantRole: 'CU', taxCode: '0100000004' }),
        ]), 'CUSTOMER')
        expect(report.rows[0]).toMatchObject({ errors: [], merchantRole: 'MBTTBL', data: { merchantRole: 'MBTTBL' } })
        expect(report.rows[1].errors.join(' ')).toContain('không phù hợp với màn đang nhập')
        expect(report.rows[2].errors.join(' ')).toContain('không có trong danh mục')
        expect(report.rows[3].errors.join(' ')).toContain('đã ngưng dùng')
        // Chọn lại trên bảng chỉ đưa ra các loại bán được và còn dùng.
        expect(report.valueOptions?.find(field => field.key === 'merchantRole')?.options.map(option => option.value)).toEqual(['TNPP', 'TNDL', 'MBTTBB', 'MBTTBL'])
    })

    it('rejects formulas and missing/duplicate/unknown headers', async () => {
        const { service } = setup()
        const book = XLSX.read(file([valid()]), { type: 'buffer' })
        book.Sheets['Nhập liệu'].B2.f = '"formula"'
        const report = await service.preview(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }), 'CUSTOMER')
        expect(report.rows[0].errors.join(' ')).toContain('công thức')
        for (const title of ['Unknown', 'Mã đối tác']) {
            book.Sheets['Nhập liệu'].B1.v = title
            expect(() => service.parse(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }), 'CUSTOMER')).toThrow(BadRequestException)
        }
    })

    function foreign() {
        const sheet = XLSX.utils.aoa_to_sheet([
            ['DANH SÁCH KHÁCH HÀNG'],
            [],
            ['STT', 'Mã KH', 'Tên khách hàng', 'MST', 'Địa chỉ', 'SĐT', 'Cột riêng'],
            [1, 'KH01', 'Công ty A', 4600123456, '1 Đường A', 901234567, 'x'],
            [2, '', 'Công ty B', '0123456789', '2 Đường B', '', 'y'],
        ])
        const book = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Ghi chú']]), 'Bìa')
        XLSX.utils.book_append_sheet(book, sheet, 'KH')
        return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    }

    it('inspects a foreign file: finds the header row, guesses columns and ignores unknown ones', () => {
        const { service } = setup()
        const result = service.inspect(foreign(), { sheet: 'KH' })
        expect(result).toMatchObject({ sheets: ['Bìa', 'KH'], sheet: 'KH', headerRow: 3, mapping: { code: 1, name: 2, taxCode: 3, billingAddress: 4, contactPhone: 5 } })
        expect(result.columns.find(column => column.title === 'Tên khách hàng')?.samples).toEqual(['Công ty A', 'Công ty B'])
        expect(result.fields.filter(field => field.required).map(field => field.key)).toEqual(['name', 'taxCode', 'billingAddress'])
    })

    it('imports with the chosen layout and keeps real Excel line numbers', async () => {
        const { service } = setup()
        const report = await service.preview(foreign(), 'CUSTOMER', { sheet: 'KH' })
        expect(report.errorCount).toBe(0)
        expect(report.rows.map(row => [row.rowNumber, row.code, row.taxCode, row.data.contactPhone])).toEqual([[4, 'KH01', '4600123456', '0901234567'], [5, '', '0123456789', undefined]])
        const manual = await service.preview(foreign(), 'CUSTOMER', { sheet: 'KH', headerRow: 3, mapping: { name: 2, taxCode: 3, billingAddress: 4, note: 6, code: null } })
        expect(manual.rows.map(row => [row.code, row.data.note])).toEqual([['', 'x'], ['', 'y']])
    })

    it('requires the mandatory fields to be mapped and rejects columns outside the sheet', () => {
        const { service } = setup()
        expect(() => service.parse(foreign(), 'CUSTOMER', { sheet: 'KH', headerRow: 3, mapping: { name: 2, taxCode: 3 } })).toThrow('Địa chỉ xuất hóa đơn')
        expect(() => service.parse(foreign(), 'CUSTOMER', { sheet: 'KH', headerRow: 3, mapping: { name: 2, taxCode: 3, billingAddress: 40 } })).toThrow('không có trong sheet')
        expect(() => service.parse(foreign(), 'CUSTOMER', { sheet: 'Không có' })).toThrow('Không tìm thấy sheet')
    })

    it('marks unresolved reference cells per row and applies values chosen on the preview table', async () => {
        const { service } = setup()
        const buffer = file([valid({ groupCode: 'DL', salesOwnerCode: 'Anh Long', merchantRole: 'phân phối' }), valid({ taxCode: '9876543210', groupCode: 'DL' })])
        const before = await service.preview(buffer, 'CUSTOMER')
        expect(before.errorCount).toBe(2)
        // "phân phối" tự hiểu là TNPP; DL và "Anh Long" chưa khớp; ô trống là để trống, trạng thái trống = Đang hoạt động.
        expect(before.rows[0].resolved).toMatchObject({ merchantRole: 'TNPP', groupCode: null, salesOwnerCode: null, status: 'Active' })
        expect(before.rows[0].source).toMatchObject({ groupCode: 'DL', salesOwnerCode: 'Anh Long' })
        expect(before.valueOptions!.find(field => field.key === 'groupCode')).toMatchObject({ mapped: true, options: [{ value: 'NHOM01', label: 'NHOM01' }] })
        // Dòng 2 chọn nhóm và NV kinh doanh dù file để trống; dòng 3 chỉ chọn nhóm và đặt trạng thái.
        const rowValues = { 2: { groupCode: 'NHOM01', salesOwnerCode: 'NV01' }, 3: { groupCode: 'NHOM01', salesOwnerCode: 'NV01', status: 'Inactive' } }
        const after = await service.preview(buffer, 'CUSTOMER', { rowValues })
        expect(after.errorCount).toBe(0)
        expect(after.rows.map(row => [row.data.groupId, row.data.salesOwnerEmpId, row.data.merchantRole ?? null, row.data.status])).toEqual([
            ['group-1', 'emp-1', 'TNPP', 'Active'],
            ['group-1', 'emp-1', null, 'Inactive'],
        ])
        expect(after.rows[1]).toMatchObject({ source: { salesOwnerCode: '' }, values: { salesOwnerCode: 'NV01' }, resolved: { salesOwnerCode: 'NV01' } })
    })

    it('creates a new group chosen on the preview table inside the import transaction', async () => {
        const { service, db, customers } = setup()
        const buffer = file([valid({ groupCode: 'Đại lý' }), valid({ taxCode: '9876543210', groupCode: 'Đại lý' }), valid({ taxCode: '1111111111', groupCode: 'nhom01' })])
        const rowValues = { 2: { groupCode: `${NEW_GROUP_PREFIX}DAILY` }, 3: { groupCode: `${NEW_GROUP_PREFIX}DAILY` }, 4: { groupCode: `${NEW_GROUP_PREFIX}NHOM01` } }
        const report = await service.preview(buffer, 'CUSTOMER', { rowValues })
        expect(report.errorCount).toBe(0)
        // NHOM01 đã có thì dùng lại, chỉ DAILY là nhóm mới (tên lấy theo giá trị trong file).
        expect(report.newGroups).toEqual([{ code: 'DAILY', name: 'Đại lý' }])
        expect(report.rows.every(row => row.resolved!.groupCode?.startsWith(NEW_GROUP_PREFIX))).toBe(true)
        expect(db.customerGroup.create).not.toHaveBeenCalled()

        const result = await service.import(buffer, 'CUSTOMER', { rowValues })
        expect(result).toEqual({ imported: 3, updated: 0, skipped: 0, savedRows: [2, 3, 4], createdGroups: ['DAILY'] })
        expect(db.customerGroup.create).toHaveBeenCalledTimes(1)
        expect(db.customerGroup.create).toHaveBeenCalledWith({ data: { code: 'DAILY', name: 'Đại lý' }, select: { id: true } })
        expect(customers.createInTransaction.mock.calls.map(([dto]) => dto.groupId)).toEqual(['group-new', 'group-new', 'group-1'])
    })

    it('fixes an invalid email typed on the preview table', async () => {
        const { service } = setup()
        const buffer = file([valid({ contactEmail: 'ketoan@abc' })])
        const before = await service.preview(buffer, 'CUSTOMER')
        expect(before.errorCount).toBe(1)
        expect(before.rows[0].resolved).toMatchObject({ contactEmail: null })
        expect(before.valueOptions!.find(field => field.key === 'contactEmail')).toMatchObject({ text: true, mapped: true })
        const after = await service.preview(buffer, 'CUSTOMER', { rowValues: { 2: { contactEmail: 'ketoan@abc.vn' } } })
        expect(after.errorCount).toBe(0)
        expect(after.rows[0].data.contactEmail).toBe('ketoan@abc.vn')
    })

    it('accepts several emails in one cell and stores them as one list', async () => {
        const { service } = setup()
        const report = await service.preview(file([valid({ contactEmail: 'khongnguyenkhanhdat@gmail.com; cttanbinhan@gmail.com' }), valid({ taxCode: '9876543210', contactEmail: 'a@x.vn, A@x.vn ;sai' })]), 'CUSTOMER')
        expect(report.rows[0].errors).toEqual([])
        expect(report.rows[0].data.contactEmail).toBe('khongnguyenkhanhdat@gmail.com; cttanbinhan@gmail.com')
        expect(report.rows[0].resolved).toMatchObject({ contactEmail: 'khongnguyenkhanhdat@gmail.com; cttanbinhan@gmail.com' })
        expect(report.rows[1].resolved).toMatchObject({ contactEmail: null })
        expect(report.rows[1].errors.join(' ')).toContain('chấm phẩy')
    })

    it('saves only valid rows when asked, then skips them on the next check', async () => {
        const { service, db, customers } = setup()
        const buffer = file([valid({ groupCode: 'Đại lý' }), valid({ taxCode: '9876543210', contactEmail: 'sai', groupCode: 'Khác' })])
        const rowValues = { 2: { groupCode: `${NEW_GROUP_PREFIX}DAILY` }, 3: { groupCode: `${NEW_GROUP_PREFIX}KHAC` } }
        await expect(service.import(buffer, 'CUSTOMER', { rowValues })).rejects.toThrow('File còn lỗi')
        const result = await service.import(buffer, 'CUSTOMER', { rowValues, onlyValid: true })
        // Nhóm KHAC chỉ dòng lỗi dùng nên chưa tạo.
        expect(result).toEqual({ imported: 1, updated: 0, skipped: 1, savedRows: [2], createdGroups: ['DAILY'] })
        expect(customers.createInTransaction).toHaveBeenCalledTimes(1)
        expect(db.customerGroup.create).toHaveBeenCalledTimes(1)
        const rest = await service.preview(buffer, 'CUSTOMER', { rowValues, skipRows: [2] })
        expect(rest.rows.map(row => row.rowNumber)).toEqual([3])
    })

    it('takes typed values for any text column, including a numeric tax code cell', async () => {
        const { service } = setup()
        const buffer = file([valid({ taxCode: 123456789, name: '' })])
        const before = await service.preview(buffer, 'CUSTOMER')
        expect(before.rows[0].resolved).toMatchObject({ name: null })
        expect(before.valueOptions!.find(field => field.key === 'taxCode')).toMatchObject({ text: true, unique: true })
        const after = await service.preview(buffer, 'CUSTOMER', { rowValues: { 2: { taxCode: '0123456789', name: 'Công ty sửa tay' } } })
        expect(after.errorCount).toBe(0)
        expect(after.rows[0].data).toMatchObject({ taxCode: '0123456789', name: 'Công ty sửa tay' })
    })

    it('updates an existing partner from the file only when asked, keeping blank cells unchanged', async () => {
        const { service, db, customers } = setup([{ id: 'p1', code: 'KH01', name: 'Tên cũ', taxCode: '0123456789', deletedAt: null }])
        customers.updateInTransaction = jest.fn().mockResolvedValue({})
        db.party.findMany.mockImplementation((args: any) => args?.where?.id
            ? Promise.resolve([{ id: 'p1', name: 'Tên cũ', billingAddress: '123 Đường thử nghiệm', shippingAddress: null, contactEmail: 'cu@abc.vn', contactPhone: '0900000000', note: null, status: 'Active', groupId: null, salesOwnerEmpId: null, accountingOwnerEmpId: null, documentOwnerEmpId: null, legalOwnerEmpId: null, managerOwnerEmpId: null, roles: [{ role: 'SUPPLIER', merchantType: null }] }])
            : Promise.resolve([{ id: 'p1', code: 'KH01', name: 'Tên cũ', taxCode: '0123456789', deletedAt: null }]))
        const buffer = file([valid({ name: 'Tên mới', contactEmail: 'moi@abc.vn', salesOwnerCode: 'NV01' }), valid({ taxCode: '9876543210' })])
        const plain = await service.preview(buffer, 'CUSTOMER')
        expect(plain.rows[0]).toMatchObject({ existing: true, badFields: ['taxCode'], resolved: { taxCode: null } })
        const asked = await service.preview(buffer, 'CUSTOMER', { updateRows: [2] })
        expect(asked.errorCount).toBe(0)
        expect(asked.rows[0].update).toEqual({ id: 'p1', code: 'KH01', name: 'Tên cũ', changes: ['tên', 'email', 'NV kinh doanh', 'thêm vai trò khách hàng'] })
        const result = await service.import(buffer, 'CUSTOMER', { updateRows: [2] })
        expect(result).toMatchObject({ imported: 1, updated: 1 })
        const [id, dto, , , source] = customers.updateInTransaction.mock.calls[0]
        expect([id, source]).toEqual(['p1', 'IMPORT'])
        // Ô trống (điện thoại) không gửi lên = giữ nguyên; không đổi MST, không gửi partyType/vai trò dịch vụ.
        expect(dto).toEqual({ name: 'Tên mới', billingAddress: '123 Đường thử nghiệm', contactEmail: 'moi@abc.vn', salesOwnerEmpId: 'emp-1', isCustomer: true })
        expect(customers.createInTransaction).toHaveBeenCalledTimes(1)
    })

    it('refuses to update when code and tax code point to two different partners', async () => {
        const { service } = setup([{ id: 'p1', code: 'KH01', name: 'A', taxCode: '1111111111', deletedAt: null }, { id: 'p2', code: 'KH02', name: 'B', taxCode: '0123456789', deletedAt: null }])
        const report = await service.preview(file([valid({ code: 'KH01' })]), 'CUSTOMER', { updateRows: [2] })
        expect(report.rows[0].errors.join(' ')).toContain('hai hồ sơ khác nhau')
    })

    it('refuses to save valid rows when none are valid', async () => {
        const { service, customers } = setup()
        await expect(service.import(file([valid({ contactEmail: 'sai' })]), 'CUSTOMER', { onlyValid: true })).rejects.toThrow('Chưa có dòng hợp lệ')
        expect(customers.createInTransaction).not.toHaveBeenCalled()
    })

    it('rejects empty files and more than 500 rows', () => {
        const { service } = setup()
        expect(() => service.parse(file([]), 'CUSTOMER')).toThrow('chưa có dòng dữ liệu')
        expect(() => service.parse(file(Array.from({ length: 501 }, (_, i) => valid({ taxCode: `TEST${i}` }))), 'CUSTOMER')).toThrow('tối đa 500')
    })

    it('rechecks current database data inside the transaction and saves nothing if any row is invalid', async () => {
        const { service, db, customers } = setup()
        const buffer = file([valid(), valid({ taxCode: '9876543210' })])
        expect((await service.preview(buffer, 'CUSTOMER')).errorCount).toBe(0)
        db.party.findMany.mockResolvedValue([{ code: 'EXISTING', name: 'Vừa tạo', taxCode: '9876543210' }])
        await expect(service.import(buffer, 'CUSTOMER')).rejects.toThrow('File còn lỗi')
        expect(customers.lockPartyWrites).toHaveBeenCalledWith(db)
        expect(customers.createInTransaction).not.toHaveBeenCalled()
    })

    it('reserves explicit codes before allocating automatic codes and uses one transaction for the entire file', async () => {
        const { service, db, customers } = setup()
        const result = await service.import(file([valid(), valid({ code: 'C2026110001', taxCode: '9876543210' })]), 'CUSTOMER')
        expect(result).toEqual({ imported: 2, updated: 0, skipped: 0, savedRows: [2, 3], createdGroups: [] })
        expect(db.$transaction).toHaveBeenCalledTimes(1)
        expect(customers.createInTransaction.mock.calls.map(([dto, tx]) => [dto.code, tx === db])).toEqual([['C2026110002', true], ['C2026110001', true]])
    })

    it('lets write failures escape the transaction so PostgreSQL rolls the whole file back', async () => {
        const { service, customers } = setup()
        customers.createInTransaction.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Database write failed'))
        await expect(service.import(file([valid(), valid({ taxCode: '9876543210' })]), 'CUSTOMER')).rejects.toThrow('Toàn bộ file đã được hủy')
    })

    it('increments long numeric code suffixes without loss of precision or repeated codes', async () => {
        const { service, customers } = setup()
        customers.generateCode.mockResolvedValue({ code: 'C2026119007199254740992' })
        await service.import(file([valid(), valid({ taxCode: '9876543210' })]), 'CUSTOMER')
        expect(customers.createInTransaction.mock.calls.map(([dto]) => dto.code)).toEqual(['C2026119007199254740992', 'C2026119007199254740993'])
    })

    it.each(['CUSTOMER', 'SUPPLIER'] as const)('creates a readable, empty %s template matching the parser', async kind => {
        const { service } = setup()
        const buffer = Buffer.from(await service.template(kind))
        const book = new ExcelJS.Workbook()
        await book.xlsx.load(buffer as any)
        expect(book.worksheets.map(sheet => sheet.name)).toEqual(['Nhập liệu', 'Hướng dẫn'])
        const sheet = book.getWorksheet('Nhập liệu')!
        expect(sheet.getCell('C2').numFmt).toBe('@')
        expect(sheet.getCell('H2').dataValidation.formulae?.[0]).toBe(kind === 'CUSTOMER' ? '"TNPP,TNDL,MBTTBB,MBTTBL"' : '"TNPP,TNDM"')
        expect(() => service.parse(buffer, kind)).toThrow('chưa có dòng dữ liệu')
        sheet.getCell('B2').value = 'Công ty thử nghiệm'
        sheet.getCell('C2').value = '0123456789'
        sheet.getCell('D2').value = '123 Đường thử nghiệm'
        const report = await service.preview(Buffer.from(await book.xlsx.writeBuffer()), kind)
        expect(report.errorCount).toBe(0)
    })
})
