import { MisaClientService, splitInvoiceSeries } from './misa-client.service'

describe('MISA: đọc kết quả phát hành', () => {
    const misa = new MisaClientService({} as any) as any
    const cfg = { templateNo: '1', serial: 'C26TPL' }
    const read = (raw: unknown) => misa.readInvoiceResult(cfg, { ok: true, httpStatus: 200, raw }, 'HD01', 'publish')

    it('vỏ ngoài success nhưng dòng kết quả có ErrorCode (không có cờ Success) → thất bại', () => {
        const result = read({
            success: true,
            publishInvoiceResult: JSON.stringify([
                { RefID: 'HD01', InvNo: null, ErrorCode: 'Invalid_[Invoice.OrgInvSeries]', DescriptionErrorCode: 'Ký hiệu hóa đơn gốc có 6 ký tự (ví dụ: C26MYY)' },
            ]),
        })
        expect(result.ok).toBe(false)
        expect(result.errorCode).toBe('Invalid_[Invoice.OrgInvSeries]')
        expect(result.errorMessage).toContain('6 ký tự')
    })

    it('phát hành mà không có số hóa đơn → không coi là đã phát hành', () => {
        const result = read({ success: true, publishInvoiceResult: JSON.stringify([{ RefID: 'HD01', InvNo: null }]) })
        expect(result.ok).toBe(false)
        expect(result.errorCode).toBe('MISA_NO_INVOICE_NUMBER')
    })

    it('có số hóa đơn → thành công', () => {
        const result = read({ success: true, publishInvoiceResult: JSON.stringify([{ RefID: 'HD01', InvNo: '00000011', InvSeries: '1C26TPL' }]) })
        expect(result).toEqual(expect.objectContaining({ ok: true, invoiceNo: '00000011' }))
    })
})

describe('MISA: mẫu số / ký hiệu hóa đơn gốc', () => {
    it('tách "1C26TPL" thành mẫu số 1 và ký hiệu C26TPL', () => {
        expect(splitInvoiceSeries('1', '1C26TPL')).toEqual({ templateNo: '1', series: 'C26TPL' })
        expect(splitInvoiceSeries(null, '1C26TPL')).toEqual({ templateNo: '1', series: 'C26TPL' })
    })
    it('ký hiệu đã đúng 6 ký tự thì giữ nguyên', () => {
        expect(splitInvoiceSeries('1', 'C26TPL')).toEqual({ templateNo: '1', series: 'C26TPL' })
    })
})

describe('MISA: mã lý do điều chỉnh / thay thế (AdjustReplaceReasonCode)', () => {
    const misa = new MisaClientService({} as any) as any
    const base = { kind: 'REPLACEMENT', originalInvoiceNo: '00000010', originalTemplateNo: '1', originalSerial: '1C26TPL', originalInvoiceDate: '2026-10-21', note: 'x' }
    it('gửi mã đã chọn, ReferenceType 1 cho thay thế, ký hiệu gốc 6 ký tự', () => {
        expect(misa.adjustmentReferenceFields({ ...base, reasonCode: 6 })).toEqual(
            expect.objectContaining({ ReferenceType: 1, AdjustReplaceReasonCode: 6, OrgInvSeries: 'C26TPL', OrgInvTemplateNo: '1' }),
        )
    })
    it('chưa chọn thì mặc định 13 — hóa đơn đã lập sai', () => {
        expect(misa.adjustmentReferenceFields(base).AdjustReplaceReasonCode).toBe(13)
    })
})
