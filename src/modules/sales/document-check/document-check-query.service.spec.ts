import * as XLSX from 'xlsx'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { DocumentCheckQueryService } from './document-check-query.service'
import { DocumentCheckService } from './document-check.service'

describe('DocumentCheckQueryService', () => {
    const db = {
        party: { findMany: jest.fn() },
        documentCheckSet: { findMany: jest.fn(), count: jest.fn(), upsert: jest.fn(), update: jest.fn() },
        documentCheckEvent: { create: jest.fn() },
        $transaction: jest.fn((ops: unknown[]) => Promise.all(ops)),
    }
    const check = { userNames: jest.fn().mockResolvedValue(new Map()) }
    const service = new DocumentCheckQueryService(db as unknown as PrismaService, check as unknown as DocumentCheckService)

    beforeEach(() => jest.clearAllMocks())

    describe('nhập file "Danh sách chứng từ" cũ', () => {
        // Cùng cấu trúc file thật (dòng tiêu đề, X/O, ngày nhận thư dạng số ngày Excel); dữ liệu giả.
        const header = ['STT', 'Tên Công ty', 'Đối tác', 'Tháng phát sinh', 'Đơn lô (1)', 'Đơn lẻ (2)', 'BB giao nhận (3)', 'BB gửi hàng (4)', 'Trạng thái', 'Trạng thái in', 'Người quản lý', 'Kế toán', 'In chứng từ', 'Ngày gửi thư', 'Ngày nhận thư', 'Ghi chú', 'Người Dùng Đã Điều Chỉnh']
        const sheet = XLSX.utils.aoa_to_sheet([
            header,
            [3, 'CÔNG TY TNHH PHƯỢNG TỪ', 'B.PHTU', '05-2025', 'O', 'X', 'X', 'O', 'Đã đủ', '', 'Nguyễn Hữu Linh', 'Lê Thị Hiên HP', 'Nguyễn Thị Huệ', '', 46147, '', 'a'],
            [2, 'CÔNG TY TNHH LƯU NGA', 'B.LUNG', '05-2025', 'X', 'X', 'X', 'X', 'Đã đủ', 'Đã in', 'Nguyễn Hữu Linh', 'Lê Thị Hiên HP', 'Nguyễn Thị Huệ', '', '', 'Đã in lại lần 3 ngày 06/03/2026', 'a'],
            [1, 'CÔNG TY KHÔNG CÓ', 'B.KHONG', '13-2025', 'X', 'X', 'X', 'O', '', '', '', '', '', '', '', 'Thiếu đơn đặt hàng', 'a'],
        ])
        const book = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(book, sheet, 'danh_sach_chung_tu_Report')
        const file = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer

        it('reads every row and matches customers by code (without "B.") or by company name', async () => {
            db.party.findMany.mockResolvedValue([
                { id: 'p-phtu', code: 'PHTU', name: 'Khác tên' },
                { id: 'p-lung', code: 'XYZ', name: 'CÔNG TY TNHH LƯU NGA' },
            ])
            const { rows } = await service.previewImport(file)
            expect(rows).toHaveLength(3)
            const phtu = rows.find((row) => row.partnerCode === 'B.PHTU')!
            expect(phtu).toMatchObject({
                customerPartyId: 'p-phtu',
                month: '2025-05',
                lot: 'O',
                retail: 'X',
                delivery: 'X',
                consignment: 'O',
                statusText: 'Đã đủ',
                manager: 'Nguyễn Hữu Linh',
                printer: 'Nguyễn Thị Huệ',
            })
            // Ngày nhận thư lưu dạng số ngày Excel (46147 = 05/05/2026).
            expect(phtu.receivedAt).toBe('2026-05-05')
            expect(rows.find((row) => row.partnerCode === 'B.LUNG')).toMatchObject({ customerPartyId: 'p-lung', note: 'Đã in lại lần 3 ngày 06/03/2026' })
            expect(rows.find((row) => row.partnerCode === 'B.KHONG')).toMatchObject({ customerPartyId: null, error: 'Tháng phát sinh không đọc được' })
        })

        it('rejects a file without the header row', async () => {
            await expect(service.previewImport(Buffer.from('không phải excel'))).rejects.toThrow()
        })

        it('stores the old row on the month set and turns "Đã đủ" into an accountant confirmation, without overwriting one', async () => {
            const row = {
                rowNo: 2,
                companyName: 'A',
                partnerCode: 'B.A',
                month: '2025-05',
                lot: 'O',
                retail: 'X',
                delivery: 'X',
                consignment: 'O',
                statusText: 'Đã đủ',
                printStatus: 'Đã in',
                manager: 'QL',
                accountant: 'KT',
                printer: 'In',
                mailedAt: null,
                receivedAt: '2026-05-05',
                note: 'Đã in lại lần 3',
                customerPartyId: 'cus-1',
                customerCode: 'A',
            }
            db.documentCheckSet.upsert.mockResolvedValueOnce({ id: 'set-1', accountantStatus: null, mailedAt: null, receivedAt: null, note: null })
            db.documentCheckSet.upsert.mockResolvedValueOnce({ id: 'set-2', accountantStatus: 'INCOMPLETE', mailedAt: null, receivedAt: null, note: 'Thiếu đơn' })
            const result = await service.commitImport([row, { ...row, customerPartyId: 'cus-2' }, { ...row, customerPartyId: null }], 'u1', 'ds.xlsx')
            expect(result).toEqual({ imported: 2, skipped: 1 })
            const first = db.documentCheckSet.update.mock.calls[0][0].data
            expect(first).toMatchObject({ accountantStatus: 'COMPLETE', note: 'Đã in lại lần 3', legacy: expect.objectContaining({ retail: 'X', source: 'EXCEL' }) })
            expect(first.receivedAt.toISOString().slice(0, 10)).toBe('2026-05-05')
            // Bộ đã được kế toán xác nhận "chưa đủ": giữ nguyên, ghi chú nối thêm.
            const second = db.documentCheckSet.update.mock.calls[1][0].data
            expect(second.accountantStatus).toBeUndefined()
            expect(second.note).toBe('Thiếu đơn\nĐã in lại lần 3')
        })
    })

    it('counts "complete" as confirmed complete, or not yet confirmed and complete by the system', async () => {
        db.documentCheckSet.findMany.mockResolvedValue([])
        db.documentCheckSet.count.mockResolvedValue(0)
        await service.list({ tab: 'complete', monthFrom: '2026-11', monthTo: '2026-11', status: 'mismatch' })
        const where = db.documentCheckSet.findMany.mock.calls[0][0].where
        expect(where.AND[1]).toEqual({ OR: [{ accountantStatus: 'COMPLETE' }, { accountantStatus: null, autoStatus: 'COMPLETE' }] })
        expect(JSON.stringify(where.AND[0])).toContain('"autoStatus":{"not":"COMPLETE"}')
    })
})
