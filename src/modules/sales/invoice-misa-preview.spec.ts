import { Prisma } from '@prisma/client'
import { MisaClientService, MisaPublishRequest } from '../../infra/misa/misa-client.service'
import { SalesInvoicesService } from './sales-invoices.service'

const request: MisaPublishRequest = {
    transactionId: 'preview-only', invoiceDate: '2026-10-22', buyerName: 'Buyer', currency: 'VND',
    subtotal: '1000', discountTotal: '100', taxTotal: '0', grandTotal: '900',
    lines: [{ lineNo: 1, description: 'DO', uom: 'LITER', qty: '10', unitPrice: '100', discountAmount: '100', taxRate: null, netAmount: '900', taxAmount: '0', lineTotal: '900' }],
}

describe('MISA pre-issuance PDF preview', () => {
    function client(mock = false) {
        const misa = new MisaClientService({} as any)
        jest.spyOn(misa, 'config').mockResolvedValue({
            mock, templateNo: '1', serial: '1C26TPL', paymentMethod: 'TM/CK', signType: 2, environment: 'PRODUCTION',
            baseUrl: 'https://developer.misa.vn/apis/itg/meinvoice', clientId: 'cid', clientSecret: 'secret', taxCode: '0101', username: 'u', password: 'p',
        } as any)
        const call = jest.spyOn(misa as any, 'call').mockResolvedValue({ ok: true, raw: { success: true, data: 'https://test.download.meinvoice.vn/preview.pdf' } })
        return { misa, call }
    }
    it('renders the exact publish payload through unpublishview only, with net prices after discount', async () => {
        const { misa, call } = client()
        const result = await misa.previewUrl(request)
        expect(result.expiresInSeconds).toBe(300)
        expect(call).toHaveBeenCalledTimes(1)
        expect(call.mock.calls[0][1]).toBe('/invoice/unpublishview')
        expect(call.mock.calls[0][2]).toEqual((misa as any).buildInvoicePayload(await misa.config(), request))
        expect((call.mock.calls[0][2] as any).OriginalInvoiceDetail[0].UnitPrice).toBe(90)
    })
    it('does not fabricate a preview or call MISA in mock mode', async () => {
        const { misa, call } = client(true)
        await expect(misa.previewUrl(request)).rejects.toThrow('Đang dùng chế độ giả lập')
        expect(call).not.toHaveBeenCalled()
    })
    it.each(['javascript:alert(1)', 'http://download.meinvoice.vn/preview.pdf', 'https://meinvoice.vn.evil.test/preview.pdf'])('rejects unsafe returned viewer URL %s', async url => {
        const { misa, call } = client()
        call.mockResolvedValue({ ok: true, raw: { success: true, data: url } })
        await expect(misa.previewUrl(request)).rejects.toThrow('không hợp lệ')
    })
    it('reports vendor rejection without falling back to a local preview', async () => {
        const { misa, call } = client()
        call.mockResolvedValue({ ok: true, raw: { success: false, errorCode: 'TemplateNotFound' } })
        await expect(misa.previewUrl(request)).rejects.toThrow('MISA chưa tạo được bản xem trước')
    })
    it('revalidates source edits and forwards only the resulting lines/totals, without saving a draft', async () => {
        const misa = { previewUrl: jest.fn().mockResolvedValue({ url: 'https://test.meinvoice.vn/preview.pdf' }) }
        const service = Object.create(SalesInvoicesService.prototype) as SalesInvoicesService
        Object.assign(service, { misa })
        const source = { salesOrderId: 'order', expectedFingerprint: 'frozen', lineEdits: [{ salesOrderLineId: 'a', qty: '10' }] }
        const preview = jest.spyOn(service, 'preview').mockResolvedValue({ buyer: { name: 'Buyer' }, currency: 'VND', lines: request.lines, totals: { subtotal: '1000', discountTotal: '100', taxTotal: '0', grandTotal: '900' } } as any)
        await service.misaPreview(source)
        expect(preview).toHaveBeenCalledWith(source)
        expect(misa.previewUrl).toHaveBeenCalledWith(expect.objectContaining({ lines: request.lines, grandTotal: '900' }))
        preview.mockRejectedValue(new Error('stale source'))
        await expect(service.misaPreview(source)).rejects.toThrow('stale source')
        expect(misa.previewUrl).toHaveBeenCalledTimes(1)
    })
    it('uses frozen saved invoice values and prevents preview of issued invoices', async () => {
        const d = (n: string) => new Prisma.Decimal(n)
        const invoice = { invoiceNoInternal: 'DB01', status: 'DRAFT', documentType: 'ORIGINAL', invoiceDate: new Date('2026-10-21'), buyerName: 'Frozen buyer', currency: 'VND', subtotal: d('1000'), discountTotal: d('100'), taxTotal: d('0'), grandTotal: d('900'), lines: request.lines.map(l => ({ ...l, qty:d(l.qty), unitPrice:d(l.unitPrice), discountAmount:d(l.discountAmount), netAmount:d(l.netAmount), taxAmount:d(l.taxAmount), lineTotal:d(l.lineTotal) })) }
        const findUnique = jest.fn().mockResolvedValue(invoice), previewUrl = jest.fn()
        const service = Object.create(SalesInvoicesService.prototype) as SalesInvoicesService
        Object.assign(service, { prisma: { salesInvoice: { findUnique } }, misa: { previewUrl } })
        await service.draftMisaPreview('id')
        expect(previewUrl).toHaveBeenCalledWith(expect.objectContaining({ buyerName: 'Frozen buyer', invoiceDate: '2026-10-21', grandTotal: '900' }))
        findUnique.mockResolvedValue({ ...invoice, status: 'ISSUED' })
        await expect(service.draftMisaPreview('id')).rejects.toThrow('Chỉ xem trước')
        expect(previewUrl).toHaveBeenCalledTimes(1)
    })
})
