import { MisaClientService, isRetryableMisaError, seriesForDate, vatRateName } from './misa-client.service'

const cfg = {
    id: null,
    baseUrl: 'https://developer.misa.vn/apis/itg/meinvoice',
    taxCode: '0101243150-733',
    username: 'u',
    password: 'p',
    clientId: 'cid',
    clientSecret: 'secret',
    templateNo: '1',
    serial: '1C26TPL',
    signType: 2,
    paymentMethod: 'TM/CK',
    publishMinGapMs: 0,
    mock: false,
    source: 'DATABASE',
    environment: 'PRODUCTION',
} as const

const baseRequest = {
    transactionId: 'HD261200001',
    invoiceDate: '2026-12-03',
    buyerCode: 'KH001',
    buyerName: 'Công ty A',
    buyerEmail: 'a@x.vn; b@x.vn',
    currency: 'VND',
    subtotal: '0',
    discountTotal: '0',
    taxTotal: '0',
    grandTotal: '0',
}

describe('MISA cổng mới: dựng dữ liệu hóa đơn', () => {
    const misa = new MisaClientService({} as any) as any

    it('gửi OptionUserDefined, IsInvoiceSummary, mã hàng / mã khách, một email, đơn vị tính bằng chữ', () => {
        const payload = misa.buildInvoicePayload(cfg, {
            ...baseRequest,
            lines: [{ lineNo: 1, itemCode: 'DO005', description: 'Dầu DO', uom: 'LITER', qty: '17900', unitPrice: '27740', discountAmount: '0', taxRate: '0.1', taxRateName: '10%', netAmount: '486701000', taxAmount: '48670100', lineTotal: '535371100' }],
        })
        expect(payload).toEqual(expect.objectContaining({ RefID: 'HD261200001', IsInvoiceSummary: false, BuyerCode: 'KH001', BuyerEmail: 'a@x.vn', TotalAmountOC: 535371100 }))
        expect(payload.OptionUserDefined).toEqual(expect.objectContaining({ QuantityDecimalDigits: '0', UnitPriceDecimalDigits: '0', AmountDecimalDigits: '0' }))
        expect(payload.OriginalInvoiceDetail[0]).toEqual(expect.objectContaining({ ItemCode: 'DO005', UnitName: 'Lít', Quantity: 17900, UnitPrice: 27190, AmountOC: 486701000 }))
    })

    it('làm tròn đồng từng dòng rồi mới cộng tổng; đơn giá lấy đủ chữ số để SL × giá ra đúng thành tiền', () => {
        const payload = misa.buildInvoicePayload(cfg, {
            ...baseRequest,
            lines: [
                { lineNo: 1, description: 'A', uom: 'LITER', qty: '3', unitPrice: '0', discountAmount: '0', taxRate: '0.08', netAmount: '1000', taxAmount: '80.4', lineTotal: '1080.4' },
                { lineNo: 2, description: 'B', uom: 'LITER', qty: '1.5', unitPrice: '0', discountAmount: '0', taxRate: '0.08', netAmount: '100', taxAmount: '8.6', lineTotal: '108.6' },
            ],
        })
        const [a, b] = payload.OriginalInvoiceDetail
        expect(a.VATAmountOC).toBe(80)
        expect(b.VATAmountOC).toBe(9)
        expect(payload.TotalVATAmountOC).toBe(89)
        expect(payload.TotalAmountOC).toBe(1189)
        expect(payload.OptionUserDefined.QuantityDecimalDigits).toBe('1')
        // 1000 / 3 cần đủ chữ số để 3 × giá làm tròn ra lại 1000.
        expect(Math.round(a.Quantity * a.UnitPrice)).toBe(1000)
        expect(Number(payload.OptionUserDefined.UnitPriceDecimalDigits)).toBeGreaterThan(0)
        expect(payload.TaxRateInfo).toEqual([{ VATRateName: '8%', AmountWithoutVATOC: 1100, VATAmountOC: 89 }])
    })

    it('môi trường TEST gắn tiền tố RefID để không đụng RefID của bên khác trên sandbox chung', () => {
        process.env.MISA_TEST_REFID_PREFIX = 'TPX-'
        expect(misa.refIdFor({ environment: 'TEST' }, 'HD1')).toBe('TPX-HD1')
        expect(misa.refIdFor({ environment: 'PRODUCTION' }, 'HD1')).toBe('HD1')
        delete process.env.MISA_TEST_REFID_PREFIX
    })

    it('chặn hóa đơn quá 400 dòng', () => {
        const line = { lineNo: 1, description: 'A', uom: 'LITER', qty: '1', unitPrice: '1', discountAmount: '0', taxRate: null, netAmount: '1', taxAmount: '0', lineTotal: '1' }
        expect(() => misa.buildInvoicePayload(cfg, { ...baseRequest, lines: Array.from({ length: 401 }, (_, i) => ({ ...line, lineNo: i + 1 })) })).toThrow('400 dòng')
    })
})

describe('MISA cổng mới: thuế suất và mã lỗi', () => {
    it('nhận các nhãn mới và đưa mức lạ về KHAC:x%', () => {
        expect(vatRateName('0.1')).toBe('10%')
        expect(vatRateName('KTPVDC')).toBe('KTPVDC')
        expect(vatRateName('0.035')).toBe('KHAC:3.5%')
        expect(vatRateName(null)).toBe('KCT')
    })

    it('nhận cả cách viết sai chính tả trong tài liệu và lỗi giới hạn tần suất là lỗi thử lại được', () => {
        expect(isRetryableMisaError('InvoiceNumberNotCotinuous')).toBe(true)
        expect(isRetryableMisaError('InvoiceNumberNotContinuous')).toBe(true)
        expect(isRetryableMisaError('TooManyRequests')).toBe(true)
        expect(isRetryableMisaError('ExistsInvoiceNextYear')).toBe(false)
    })
})

describe('MISA cổng mới: đọc phản hồi', () => {
    const misa = new MisaClientService({} as any) as any
    const read = (raw: unknown) => misa.readInvoiceResult(cfg, { ok: true, httpStatus: 200, raw }, 'HD01', 'publish')

    it('đọc được trường viết hoa (Success / PublishInvoiceResult) và lấy TransactionID', () => {
        const result = read({ Success: true, PublishInvoiceResult: JSON.stringify([{ RefID: 'HD01', InvNo: '00000012', TransactionID: 'ABC123', InvSeries: '1C26TPL' }]) })
        expect(result).toEqual(expect.objectContaining({ ok: true, invoiceNo: '00000012', misaTransactionId: 'ABC123' }))
    })

    it('lỗi trong dòng kết quả kèm vỏ success=false: lấy mã của dòng, kèm lời giải thích tiếng Việt', () => {
        const result = read({ success: false, publishInvoiceResult: JSON.stringify([{ RefID: 'HD01', ErrorCode: 'ExistsInvoiceNextYear', DescriptionErrorCode: 'Đã phát sinh hóa đơn của năm tiếp theo' }]) })
        expect(result.ok).toBe(false)
        expect(result.errorCode).toBe('ExistsInvoiceNextYear')
        expect(result.errorMessage).toContain('năm sau')
    })

    it('SignType không được hỗ trợ báo rõ cách sửa', () => {
        const result = read({ Success: false, ErrorCode: 'APINotSupportTypeInvoice', DescriptionErrorCode: 'Không hỗ trợ giá trị SignType = 1' })
        expect(result.errorCode).toBe('APINotSupportTypeInvoice')
        expect(result.errorMessage).toContain('HSM')
    })
})

describe('MISA cổng mới: trạng thái, xem hóa đơn, phát hành chưa rõ kết quả', () => {
    function client() {
        const misa = new MisaClientService({} as any) as any
        jest.spyOn(misa, 'config').mockResolvedValue(cfg)
        const call = jest.spyOn(misa, 'call')
        return { misa, call }
    }

    it.each([
        { ok: false, raw: { Success: true, Data: [] } },
        { ok: true, raw: { Success: false, ErrorCode: 'DENIED', Data: [] } },
        { ok: true, raw: { Success: true, Data: 'not json' } },
        { ok: true, raw: { Success: true, Data: [{ RefID: 'OTHER', InvNo: '123' }] } },
        { ok: true, raw: { Success: true, Data: [{ StatusCode: 1 }] } },
        { ok: true, raw: { Success: true, Data: [{ StatusCode: 1, InvNo: '123', IsDelete: true }] } },
    ])('never interprets an inconclusive response as permission to resend', async (response) => {
        const { misa, call } = client()
        call.mockResolvedValue(response)
        await expect(misa.getStatus('HD01')).rejects.toThrow('Chưa xác minh')
    })
    it('checks the provider before any status call', async () => {
        const { misa, call } = client()
        await expect(misa.getStatus('HD01', 'other-provider')).rejects.toThrow('Cấu hình MISA')
        expect(call).not.toHaveBeenCalled()
    })
    it('StatusCode 0 là đang xử lý, chưa coi là đã phát hành', async () => {
        const { misa, call } = client()
        call.mockResolvedValue({ ok: true, raw: { Success: true, Data: [{ RefID: 'HD01', StatusCode: 0, InvNo: null }] } })
        await expect(misa.getStatus('HD01')).resolves.toEqual(expect.objectContaining({ published: false, processing: true }))
        expect(call.mock.calls[0][1]).toContain('inputType=2')
    })

    it('StatusCode 1 có số hóa đơn là đã phát hành', async () => {
        const { misa, call } = client()
        call.mockResolvedValue({ ok: true, raw: { success: true, data: JSON.stringify([{ StatusCode: 1, InvNo: '00000013', TransactionID: 'TX1' }]) } })
        await expect(misa.getStatus('HD01')).resolves.toEqual(expect.objectContaining({ published: true, invoiceNo: '00000013', misaTransactionId: 'TX1' }))
    })

    it('publishview trả mảng { TransactionID, Link }', async () => {
        const { misa, call } = client()
        call.mockResolvedValue({ ok: true, raw: { Success: true, Data: [{ TransactionID: 'TX1', Link: 'https://download.meinvoice.vn/view?code=1' }] } })
        await expect(misa.viewUrl('TX1')).resolves.toBe('https://download.meinvoice.vn/view?code=1')
        expect(call.mock.calls[0][2]).toEqual(['TX1'])
    })

    it('InvoiceDuplicated: hỏi lại trạng thái, đã ra thì ghi nhận thành công thay vì báo lỗi', async () => {
        process.env.MISA_STATUS_POLL_MS = '0'
        const { misa } = client()
        jest.spyOn(misa, 'getStatus').mockResolvedValue({ published: true, invoiceNo: '00000014', misaTransactionId: 'TX2' })
        const result = await misa.settleUncertain({ ok: false, errorCode: 'InvoiceDuplicated' }, 'HD01')
        expect(result).toEqual(expect.objectContaining({ ok: true, invoiceNo: '00000014', misaTransactionId: 'TX2' }))
        delete process.env.MISA_STATUS_POLL_MS
    })

    it('MISA còn đang xử lý sau 3 lần hỏi: báo để Thử lại, không phát hành lại', async () => {
        process.env.MISA_STATUS_POLL_MS = '0'
        const { misa } = client()
        const status = jest.spyOn(misa, 'getStatus').mockResolvedValue({ published: false, processing: true })
        const result = await misa.settleUncertain({ ok: false, errorCode: 'MISA_NO_INVOICE_NUMBER' }, 'HD01')
        expect(status).toHaveBeenCalledTimes(3)
        expect(result.errorCode).toBe('MISA_STILL_PROCESSING')
        expect(isRetryableMisaError(result.errorCode)).toBe(true)
        delete process.env.MISA_STATUS_POLL_MS
    })

    it('thiếu ClientSecret thì không gọi ra ngoài', async () => {
        const { misa, call } = client()
        misa.config.mockResolvedValue({ ...cfg, clientSecret: '' })
        await expect(misa.getStatus('HD01')).rejects.toThrow('ClientSecret')
        expect(call).not.toHaveBeenCalled()
    })

    it('SignType 1 bị chặn trước khi gọi MISA', async () => {
        const { misa, call } = client()
        misa.config.mockResolvedValue({ ...cfg, signType: 1 })
        await expect(misa.getStatus('HD01')).rejects.toThrow('hình thức ký')
        expect(call).not.toHaveBeenCalled()
    })
})

describe('MISA cổng mới: ký hiệu theo năm', () => {
    it('đổi số năm của ký hiệu theo ngày hóa đơn', () => {
        expect(seriesForDate('1C26TYY', '2027-01-02')).toBe('1C27TYY')
        expect(seriesForDate('1K26TYY', '2026-12-31')).toBe('1K26TYY')
        expect(seriesForDate('C26TYY', '2027-01-02')).toBe('C26TYY')
    })

    it('kiểm tra kết nối báo ký hiệu không có trên tài khoản', () => {
        const misa = new MisaClientService({} as any) as any
        const templates = [{ invSeries: '1C26TYY', inactive: false }]
        expect(misa.serialCheck({ ...cfg, serial: '1C26TPL' }, templates, 2026)).toEqual({ configured: '1C26TPL', expected: '1C26TPL', found: false })
        expect(misa.serialCheck({ ...cfg, serial: '1C25TYY' }, templates, 2026).found).toBe(true)
    })
})

describe('MISA cổng mới: hành vi thực tế đo trên sandbox', () => {
    it('gửi lại RefID đã phát hành (DuplicateInvoiceRefID) → hỏi trạng thái và ghi nhận, không báo lỗi', async () => {
        process.env.MISA_STATUS_POLL_MS = '0'
        const misa = new MisaClientService({} as any) as any
        jest.spyOn(misa, 'getStatus').mockResolvedValue({ published: true, invoiceNo: '00002302', misaTransactionId: 'PKFNF9K9LD1B' })
        const result = await misa.settleUncertain({ ok: false, errorCode: 'DuplicateInvoiceRefID' }, 'HD01')
        expect(result).toEqual(expect.objectContaining({ ok: true, invoiceNo: '00002302' }))
        delete process.env.MISA_STATUS_POLL_MS
    })

    it('tải XML: MISA trả thẳng nội dung XML ở trường Data, không phải base64', async () => {
        const misa = new MisaClientService({} as any) as any
        jest.spyOn(misa, 'config').mockResolvedValue(cfg)
        jest.spyOn(misa, 'call').mockResolvedValue({ ok: true, raw: { Success: true, Data: [{ TransactionID: 'TX', Data: '<HDon><DLHDon Id="TX"/></HDon>', ErrorCode: null }] } })
        const file = await misa.download('TX', 'Xml')
        expect(file.content.toString('utf8')).toBe('<HDon><DLHDon Id="TX"/></HDon>')
        expect(file.mimeType).toBe('application/xml')
    })
})
