import { BadRequestException } from '@nestjs/common'
import { plainToInstance } from 'class-transformer'
import { validateSync } from 'class-validator'
import ExcelJS from 'exceljs'
import * as XLSX from 'xlsx'
import { CustomerImportService, IMPORT_COLUMNS } from './customer-import.service'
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
const valid = (overrides: Record<string, unknown> = {}) => ({ name: ' Công ty thử nghiệm ', taxCode: '0123456789', billingAddress: '123 Đường thử nghiệm', ...overrides })

describe('Customer Excel import', () => {
    function setup(parties: any[] = []) {
        const db: any = {
            party: { findMany: jest.fn().mockResolvedValue(parties) },
            customerGroup: { findMany: jest.fn().mockResolvedValue([{ id: 'group-1', code: 'NHOM01' }]) },
            employee: { findMany: jest.fn().mockResolvedValue([{ id: 'emp-1', code: 'NV01' }]) },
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
        expect(result).toEqual({ imported: 2 })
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
        expect(sheet.getCell('H2').dataValidation.formulae?.[0]).toBe(kind === 'CUSTOMER' ? '"TNPP,TNDL"' : '"TNPP,TNDM"')
        expect(() => service.parse(buffer, kind)).toThrow('chưa có dòng dữ liệu')
        sheet.getCell('B2').value = 'Công ty thử nghiệm'
        sheet.getCell('C2').value = '0123456789'
        sheet.getCell('D2').value = '123 Đường thử nghiệm'
        const report = await service.preview(Buffer.from(await book.xlsx.writeBuffer()), kind)
        expect(report.errorCount).toBe(0)
    })
})
