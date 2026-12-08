import { Prisma, VatRateKind } from '@prisma/client'
import { vatOf } from '../sales/sales-invoices.service'
import { VatRatesService } from './vat-rates.service'

const d = (n: string) => new Prisma.Decimal(n)

describe('Loại thuế GTGT → nhãn hóa đơn MISA', () => {
    it.each([
        [VatRateKind.KCT, 'KCT'],
        [VatRateKind.KKKNT, 'KKKNT'],
        [VatRateKind.KTPVDC, 'KTPVDC'],
        [VatRateKind.KTGTT, 'KTGTT'],
    ])('%s: tiền thuế 0, nhãn %s', (kind, label) => {
        expect(vatOf({ taxRate: null, vatRate: { rate: d('0'), isExempt: true, kind } }, null)).toEqual({ taxRate: null, taxRateName: label })
    })

    it('thuế suất chuẩn in đúng số, mức lạ in KHAC:x%', () => {
        expect(vatOf({ taxRate: null, vatRate: { rate: d('10'), isExempt: false, kind: VatRateKind.RATE } }, null).taxRateName).toBe('10%')
        expect(vatOf({ taxRate: null, vatRate: { rate: d('3.5'), isExempt: false, kind: VatRateKind.RATE } }, null).taxRateName).toBe('KHAC:3.5%')
    })

    it('dòng thuế cũ chưa có loại mà đánh dấu miễn thuế vẫn ra KCT', () => {
        expect(vatOf({ taxRate: null, vatRate: { rate: d('0'), isExempt: true } }, null).taxRateName).toBe('KCT')
    })
})

describe('Danh mục thuế: loại và cờ miễn thuế đi cùng nhau', () => {
    const service = new VatRatesService({} as any) as any

    it('loại 0đ luôn thuế suất 0 và isExempt = true', () => {
        expect(service.normalize({ name: 'KTGTT', kind: VatRateKind.KTGTT, rate: 10 })).toEqual(
            expect.objectContaining({ kind: VatRateKind.KTGTT, isExempt: true, rate: d('0') }),
        )
    })

    it('cách gọi cũ isExempt = true thành KCT; không gửi gì là thuế suất %', () => {
        expect(service.normalize({ name: 'Không chịu thuế', isExempt: true, rate: 0 }).kind).toBe(VatRateKind.KCT)
        expect(service.normalize({ name: '10%', rate: 10 })).toEqual(expect.objectContaining({ kind: VatRateKind.RATE, isExempt: false }))
    })
})
