import { classifyMisaRow, parseDescription, type MisaLedgerRow } from './misa-ledger.parser'
import { reconcileMisa, type SystemInvoiceLine, type SystemMove } from './misa-reconciliation.logic'

let rowNo = 10
const misa = (patch: Partial<MisaLedgerRow>): MisaLedgerRow => ({
    rowNo: rowNo++, kind: 'SALE', date: '2026-10-01', docNo: `XK${rowNo}`, invoiceNo: '', description: '', productCode: 'E10',
    productName: 'Xăng E10 RON 95 Mức 3', uom: 'Lít', unitPrice: 0, inQty: 0, inValue: 0, outQty: 0, outValue: 0, docType: '',
    objectCode: '', objectName: '', orderCode: '', plate: '', driver: '', ...patch,
})
let moveNo = 0
const move = (patch: Partial<SystemMove>): SystemMove => ({
    key: `m${++moveNo}`, cardKey: 'ANPH:KNS', date: '2026-10-01', at: moveNo, kind: 'DELIVERY', productId: 'p-e10', inQty: 0, outQty: 0,
    docNo: `PX${moveNo}`, orderNo: '', plate: '', driver: '', partnerCode: '', partnerName: '', orderKind: 'SINGLE', invoices: [],
    supplierInvoiceNos: [], supplierTaxCode: '0101', cardSupplierCode: 'M.ANPH', warehouseName: 'Nghi Sơn', ...patch,
})
const invoiceLine = (patch: Partial<SystemInvoiceLine>): SystemInvoiceLine => ({
    no: '00014005', serial: '1C26TPL', date: '2026-10-01', status: 'ISSUED', customerCode: 'B.DONGXUAN', customerName: 'Đồng Xuân',
    productId: 'p-e10', qty: 0, amount: 0, ...patch,
})
const run = (ledger: MisaLedgerRow[], moves: SystemMove[], invoiceLines: SystemInvoiceLine[] = []) =>
    reconcileMisa({ ledger, moves, invoiceLines, hasLedger: true, productOf: (code) => (code === 'E10' ? 'p-e10' : code === 'DO' ? 'p-do' : null), productName: () => 'E10' })

describe('parser helpers', () => {
    it('phân loại chứng từ MISA', () => {
        expect(classifyMisaRow('Xuất kho bán hàng', 0, 10)).toBe('SALE')
        expect(classifyMisaRow('Nhập kho từ hàng bán trả lại', 10, 0)).toBe('SALE_RETURN')
        expect(classifyMisaRow('Mua hàng trong nước nhập kho chưa thanh toán', 10, 0)).toBe('PURCHASE')
        expect(classifyMisaRow('Xuất chuyển kho nội bộ', 0, 10)).toBe('TRANSFER')
        expect(classifyMisaRow('Xuất kho khác', 0, 10)).toBe('OTHER_OUT')
    })
    it('tách mã đơn, lái xe, BKS khỏi diễn giải (có hoặc không có chữ BKS)', () => {
        expect(parseDescription('Xuất chuyển kho nội bộ CHXD SỐ 6, lái xe Nguyễn Văn Chức, BKS 36H-06099, mã //B261000001CHXDSO6'))
            .toEqual({ orderCode: 'B261000001CHXDSO6', plate: '36H-06099', driver: 'Nguyễn Văn Chức' })
        expect(parseDescription('Xuất chuyển kho nội bộ CHXD SỐ 6, lái xe Vũ Đức Phong., 36RM-00763, mã //B261000015CHXDSO6'))
            .toEqual({ orderCode: 'B261000015CHXDSO6', plate: '36RM-00763', driver: 'Vũ Đức Phong' })
        expect(parseDescription('Mua hàng của CÔNG TY ANH PHÁT theo hóa đơn số 9411 mã //TE2609008ANHPHAT').orderCode).toBe('TE2609008ANHPHAT')
    })
})

describe('reconcileMisa', () => {
    it('chuyến có HĐ khớp số lượng HĐ trên MISA (số HĐ bỏ số 0 đầu) → khớp, lấy tên khách từ MISA', () => {
        const trip = move({ outQty: 50000, invoices: [{ no: '14005', status: 'ISSUED' }] })
        const out = run(
            [misa({ invoiceNo: '00014005', outQty: 50000, objectName: 'CÔNG TY ĐỒNG XUÂN' })],
            [trip],
            [invoiceLine({ no: '14005', qty: 50000 })],
        )
        expect(out.results.get(trip.key)).toMatchObject({ status: 'MATCHED', invoiceNos: ['14005'], customerName: 'CÔNG TY ĐỒNG XUÂN' })
        expect(out.unmatched).toHaveLength(0)
        expect(out.invoiceChecks[0].status).toBe('MATCHED')
    })

    it('HĐ gom 2 chuyến: so tổng HĐ; lệch thì cả hai chuyến báo lệch', () => {
        const a = move({ outQty: 6000, invoices: [{ no: '00014011', status: 'ISSUED' }] })
        const b = move({ outQty: 4895, invoices: [{ no: '00014011', status: 'ISSUED' }] })
        const ok = run([misa({ invoiceNo: '00014011', outQty: 10895 })], [a, b], [invoiceLine({ no: '00014011', qty: 10895 })])
        expect(ok.results.get(a.key)?.status).toBe('MATCHED')
        const bad = run([misa({ invoiceNo: '00014011', outQty: 10000 })], [a, b], [invoiceLine({ no: '00014011', qty: 10895 })])
        expect(bad.results.get(b.key)).toMatchObject({ status: 'VARIANCE' })
        expect(bad.results.get(b.key)?.note).toContain('hệ thống 10.895 / MISA 10.000')
    })

    it('chuyến chưa xuất HĐ; HĐ hệ thống chưa lên MISA; HĐ chỉ có trên MISA', () => {
        const noInvoice = move({ outQty: 100 })
        const notInMisa = move({ outQty: 200, invoices: [{ no: '00099999', status: 'ISSUED' }] })
        const out = run(
            [misa({ invoiceNo: '00015000', outQty: 300, objectName: 'Khách xuất tay' })],
            [noInvoice, notInMisa],
            [invoiceLine({ no: '00099999', qty: 200 })],
        )
        expect(out.results.get(noInvoice.key)?.status).toBe('NO_INVOICE')
        expect(out.results.get(notInMisa.key)?.status).toBe('NOT_IN_MISA')
        expect(out.invoiceChecks.map((check) => check.status).sort()).toEqual(['MISA_ONLY', 'SYSTEM_ONLY'])
        // HĐ chỉ có trên MISA nằm ở bảng hóa đơn, không kê lại ở danh sách dòng MISA chưa ghép.
        expect(out.invoiceChecks.find((check) => check.status === 'MISA_ONLY')?.customer).toBe('Khách xuất tay')
        expect(out.unmatched).toHaveLength(0)
    })

    it('MISA xuất rồi hủy HĐ (nhập trả lại cùng số HĐ) và hệ thống đã hủy HĐ → coi như khớp (0 = 0), không báo lệch', () => {
        const out = run(
            [misa({ invoiceNo: '00014285', outQty: 8000 }), misa({ kind: 'SALE_RETURN', invoiceNo: '00014285', inQty: 8000 })],
            [],
            [invoiceLine({ no: '00014285', qty: 8000, status: 'CANCELLED' })],
        )
        expect(out.invoiceChecks.every((check) => check.status === 'MATCHED')).toBe(true)
        expect(out.unmatched).toHaveLength(0)
    })

    it('nhập mua ghép theo mã đơn trong diễn giải, cộng cả tháng; điền thông tin mua từ MISA', () => {
        const r1 = move({ kind: 'RECEIPT', inQty: 10000, orderNo: 'TM261000012ANHPHATPETRO' })
        const r2 = move({ kind: 'RECEIPT', inQty: 11370, orderNo: 'TM261000012ANHPHATPETRO' })
        const row = misa({ kind: 'PURCHASE', invoiceNo: '9411', orderCode: 'TM261000012ANHPHATPETRO', inQty: 21370, inValue: 21370 * 20000, objectName: 'CÔNG TY ANH PHÁT PETRO' })
        const out = run([row], [r1, r2])
        expect(out.results.get(r1.key)).toMatchObject({ status: 'MATCHED', invoiceNos: ['9411'] })
        expect(out.results.get(r2.key)?.purchase).toMatchObject({ supplierName: 'CÔNG TY ANH PHÁT PETRO', qty: 21370, unitPrice: 20000, taxCode: '0101' })
        const short = run([{ ...row, inQty: 20000 }], [r1, r2])
        expect(short.results.get(r1.key)?.status).toBe('VARIANCE')
    })

    it('nhập mua MISA không ghi mã đơn: ghép dự phòng theo số HĐ mua của đơn', () => {
        const receipt = move({ kind: 'RECEIPT', inQty: 3255, orderNo: 'TM261000025ANHPHATPETRO', supplierInvoiceNos: ['0009500'] })
        const out = run([misa({ kind: 'PURCHASE', invoiceNo: '9500', inQty: 3255 })], [receipt])
        expect(out.results.get(receipt.key)?.status).toBe('MATCHED')
        expect(out.unmatched).toHaveLength(0)
    })

    it('xuất cho cửa hàng nội bộ: MISA ghi chuyển kho theo mã đơn, không cần HĐ', () => {
        const trip = move({ outQty: 16073, orderNo: 'B261000001CHXDSO6' })
        const out = run([misa({ kind: 'TRANSFER', docNo: 'CK00358', orderCode: 'B261000001CHXDSO6', outQty: 16073 })], [trip])
        expect(out.results.get(trip.key)).toMatchObject({ status: 'MATCHED', invoiceNos: ['CK00358'] })
    })

    it('hao hụt: dòng xuất khác có mã NCC của thẻ, cùng hàng, cùng số lượng', () => {
        const loss = move({ kind: 'ADJUSTMENT', outQty: 11926 })
        const out = run([
            misa({ kind: 'OTHER_OUT', outQty: 11926, description: 'Xuất kho hao hụt Dầu - M.XDQD - Kho K99' }),
            misa({ kind: 'OTHER_OUT', outQty: 11926, description: 'Xuất kho hao hụt Dầu - M.ANPH - Kho Nghi Sơn' }),
        ], [loss])
        expect(out.results.get(loss.key)?.status).toBe('MATCHED')
        expect(out.unmatched.map((row) => row.description)).toEqual(['Xuất kho hao hụt Dầu - M.XDQD - Kho K99'])
    })

    it('chuyển giữa các kho NCC: MISA không theo dõi', () => {
        const transfer = move({ kind: 'TRANSFER_OUT', outQty: 500 })
        expect(run([], [transfer]).results.get(transfer.key)?.status).toBe('NOT_TRACKED')
    })

    it('mã hàng MISA chưa ghép thì ghi rõ lý do', () => {
        const out = run([misa({ productCode: 'LẠ', kind: 'OTHER_OUT', outQty: 5 })], [])
        expect(out.unmatched[0].reason).toContain('chưa ghép')
    })
})
