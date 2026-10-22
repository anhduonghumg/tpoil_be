import * as XLSX from 'xlsx'
import { dateFromFileName, inspectReport, internalFingerprint, parseReport, quantity, reconcile } from './daily-reconciliation.logic'
import type { ExternalRow, ImportOptions, InternalRow } from './daily-reconciliation.logic'

const options: ImportOptions = {
    template: 'HGK', mode: 'NCC', sheets: ['E10'], dateFrom: '2026-09-29', dateTo: '2026-09-29',
    basis: 'ACTUAL', productMapping: { E10: 'p-e10' },
}
const ext = (over: Partial<ExternalRow> = {}): ExternalRow => ({
    key: 'E10:3', rowNo: 3, sheet: 'E10', date: '2026-09-29', productCode: 'E10', receiptNo: '', orderNo: 'L01',
    plate: '51C-123.45', owner: '', actualQty: '1000', v15Qty: null, cancelled: false, closingQty: null, raw: [], errors: [], ...over,
})
const int = (over: Partial<InternalRow> = {}): InternalRow => ({
    key: 'receipt:1', date: '2026-09-29', productId: 'p-e10', productName: 'E10', receiptNo: 'NK01', orderNo: 'L01',
    plate: '51C12345', releaseCode: 'NCC', actualQty: '1000', v15Qty: '990', cancelled: false, ...over,
})

describe('daily reconciliation logic', () => {
    it('fingerprints internal rows independently of key order (JSONB reorders keys)', () => {
        const row = int()
        const reordered = Object.fromEntries(Object.entries(row).reverse()) as InternalRow
        expect(internalFingerprint([reordered])).toBe(internalFingerprint([row]))
        expect(internalFingerprint([int({ actualQty: '999' })])).not.toBe(internalFingerprint([row]))
    })

    it('rounds float noise from formula cells instead of rejecting the row', () => {
        expect(quantity(4938.000000000001)).toBe('4938')
        expect(quantity('1.234,5')).toBe('1234.5')
        expect(() => quantity(-1)).toThrow()
    })

    it('auto-matches a plate-only row when it has a single candidate', () => {
        const [result] = reconcile([ext()], [int()], options)
        expect(result.status).toBe('MATCHED')
        expect(result.resolved).toBe(true)
    })

    it('uses the order number to pick among several same-plate candidates', () => {
        const results = reconcile([ext()], [int({ key: 'receipt:1', orderNo: 'L99' }), int({ key: 'receipt:2' })], options)
        expect(results[0].internal?.key).toBe('receipt:2')
        expect(results[0].status).toBe('MATCHED')
    })

    it('leaves plate-only rows ambiguous when the order number does not decide', () => {
        const results = reconcile([ext({ orderNo: '' })], [int({ key: 'receipt:1' }), int({ key: 'receipt:2' })], options)
        expect(results[0].status).toBe('AMBIGUOUS')
    })

    it('does not list documents of the other code as internal-only', () => {
        const results = reconcile([ext()], [int(), int({ key: 'receipt:9', plate: '99X', releaseCode: 'TP' })], options)
        expect(results.map(r => r.status)).toEqual(['MATCHED'])
    })

    describe('TP template (supplier numbers its own receipts)', () => {
        const tp: ImportOptions = { ...options, template: 'TP', mode: 'TP', productMapping: { E10: 'p-e10' } }
        const tpExt = (over: Partial<ExternalRow> = {}) => ext({ receiptNo: 'NCC-XK-000123', orderNo: '', v15Qty: '990', ...over })
        const issue = (over: Partial<InternalRow> = {}) => int({ key: 'issue:1', receiptNo: '', orderNo: 'DH01', releaseCode: 'TP', ...over })

        it('matches by plate, day and product even though receipt numbers differ', () => {
            const [result] = reconcile([tpExt()], [issue({ receiptNo: 'PX-77' })], tp)
            expect(result.internal?.key).toBe('issue:1')
            expect(result.status).toBe('MATCHED')
        })

        it('prefers a document carrying the supplier receipt number when one was typed in', () => {
            const results = reconcile([tpExt()], [issue(), issue({ key: 'issue:2', receiptNo: 'ncc-xk-000123' })], tp)
            expect(results[0].internal?.key).toBe('issue:2')
        })

        it('separates two trips of the same truck by exact quantity', () => {
            const rows = [tpExt({ key: 'r1' }), tpExt({ key: 'r2', actualQty: '2000', v15Qty: '1980' })]
            const results = reconcile(rows, [issue(), issue({ key: 'issue:2', actualQty: '2000', v15Qty: '1980' })], tp)
            expect(results.map(r => [r.key, r.internal?.key, r.status])).toEqual([['r1', 'issue:1', 'MATCHED'], ['r2', 'issue:2', 'MATCHED']])
        })

        it('asks the user when two trips of the same truck carry the same quantity', () => {
            const results = reconcile([tpExt({ key: 'r1' }), tpExt({ key: 'r2' })], [issue(), issue({ key: 'issue:2' })], tp)
            expect(results.filter(r => r.external).map(r => r.status)).toEqual(['AMBIGUOUS', 'AMBIGUOUS'])
        })
    })

    it('still flags a matched document of the other code as WRONG_MODE', () => {
        const [result] = reconcile([ext()], [int({ releaseCode: 'TP' })], options)
        expect(result.status).toBe('WRONG_MODE')
    })
})

// Layouts copied from real supplier files (TP "report_BC_14", HGK one sheet per product/depot).
const book = (sheets: Record<string, unknown[][]>) => {
    const wb = XLSX.utils.book_new()
    for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name)
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}
const tpSheet = [
    ['STT', 'Đơn vị chủ hàng', 'Số phiếu XK', 'Đơn vị nhận (Khách hàng)', 'Trạng thái', 'Nhiệt độ', 'Tỷ trọng', 'Lái xe', 'Biển số xe', 'Xăng RON95-III', '', 'Xăng E10 RON95-III', '', 'DO 0,05S-II', '', 'DO 0.001S', ''],
    ['', '', '', '', '', '', '', '', '', 'Lít TT', 'Lít 15', 'Lít TT', 'Lít 15', 'Lít TT', 'Lít 15', 'Lít TT', 'Lít 15'],
    ['1', 'THIÊN PHÚC', '0096357', 'THIÊN PHÚC', 'Đã hoàn thiện', '32,90', '0,8328', 'Lương Văn Đoàn', '29e 75221', '', '', '', '', 3970, 3908, '', ''],
]
const hgkSheet = (product: string, depot: string, rows: unknown[][]) => [
    ['Khách Hàng', 'Ngày lấy hàng', 'Số lệnh', 'Ngày - CK', 'BSX', 'Lái xe', 'Tổng lô', 'Mặt hàng', 'Kho', 'Hàng đã lấy', 'Tồn'],
    ['thienphuc', null, 33.58, '03/09-1320', null, null, 7500000, product, depot, null, null],
    ...rows,
]

describe('reading supplier files without user input', () => {
    it('takes the suggested day from the file name', () => {
        expect(dateFromFileName('TP 27-9-2026 (1).xlsx')).toBe('2026-09-27')
        expect(dateFromFileName('bao-cao-2026.09.05.xlsx')).toBe('2026-09-05')
        expect(dateFromFileName('HGK thiên phúc.xlsx')).toBeNull()
    })

    it('recognises a TP file, its day and product codes', () => {
        const info = inspectReport(book({ report_BC_14: tpSheet }), 'TP 27-9-2026.xlsx', '2026-09-30')
        expect(info).toMatchObject({ template: 'TP', mode: 'TP', suggestedDate: '2026-09-27' })
        expect(info.groups).toEqual([expect.objectContaining({ sheets: ['report_BC_14'], productCodes: ['DO005'], rowCount: 1, errorCount: 0 })])
    })

    it('splits an HGK file into one group per supplier depot and suggests its latest day', () => {
        const file = book({
            E10: hgkSheet('E10', 'HL', [['thienphuc', '04/09', '33/1', null, '15C 29503', 'A', null, 'E10', 'HL', 16140, 7483860]]),
            DO: hgkSheet('DO', 'NĐV', [['thienphuc', '09/09', '77/1', null, '29E 28675', 'B', null, 'DO', 'NĐV', 9980, 490020]]),
        })
        const info = inspectReport(file, 'HGK thiên phúc.xlsx', '2026-09-30')
        expect(info).toMatchObject({ template: 'HGK', mode: 'NCC', suggestedDate: '2026-09-09' })
        expect(info.groups.map(g => [g.sourceWarehouse, g.sheets, g.productCodes])).toEqual([['HL', ['E10'], ['E10']], ['NĐV', ['DO'], ['DO']]])
    })

    it('parses every sheet of a group in one session', () => {
        const file = book({
            E10: hgkSheet('E10', 'HL', [['thienphuc', '09/09', '33/1', null, '15C 29503', 'A', null, 'E10', 'HL', 16140, 1]]),
            E10b: hgkSheet('E10', 'HL', [['thienphuc', '09/09', '34/1', null, '15C 29504', 'A', null, 'E10', 'HL', 100, 1]]),
        })
        const report = parseReport(file, { ...options, sheets: ['E10', 'E10b'], dateFrom: '2026-09-09', dateTo: '2026-09-09' })
        expect(report.rows.map(r => r.key)).toEqual(['E10:3', 'E10b:3'])
        expect(report.sourceWarehouse).toBe('HL')
    })

    it('rejects a file that matches no supported layout', () => {
        expect(() => inspectReport(book({ Sheet1: [['a', 'b']] }), 'x.xlsx', '2026-09-30')).toThrow('không đúng mẫu')
    })
})
