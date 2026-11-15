import { Prisma } from '@prisma/client'
import { SalesInvoicesService } from './sales-invoices.service'

describe('Unissued invoice line details', () => {
    const decimal = (value: string) => new Prisma.Decimal(value)
    const summarize = (lines: any[]) => (SalesInvoicesService.prototype as any).summarizeUnissuedLines(lines, null)

    it('keeps product, quantity, per-unit discount, price and tax together, including repeated products', () => {
        const result = summarize([
            { productCode: 'DO', qty: decimal('10'), unitPrice: decimal('20000'), discountAmount: decimal('100'), taxRate: null },
            { productCode: 'E10', qty: decimal('20'), unitPrice: decimal('25000'), discountAmount: decimal('200'), taxRate: decimal('0.1') },
            { productCode: 'DO', qty: decimal('5'), unitPrice: decimal('21000'), discountAmount: decimal('50'), taxRate: decimal('0') },
        ])
        expect(result.estimatedLines).toEqual([
            { productCode: 'DO', qty: '10', discountUnitPrice: '100', netUnitPrice: '19900', paymentUnitPrice: '19900', taxRateName: 'KCT', lineTotal: '199000' },
            { productCode: 'E10', qty: '20', discountUnitPrice: '200', netUnitPrice: '24800', paymentUnitPrice: '27280', taxRateName: '10%', lineTotal: '545600' },
            { productCode: 'DO', qty: '5', discountUnitPrice: '50', netUnitPrice: '20950', paymentUnitPrice: '20950', taxRateName: '0%', lineTotal: '104750' },
        ])
        expect(result.estimatedGrandTotal).toBe('849350')
        expect(result.estimatedQty).toBe('35')
        expect(result.itemCodes).toEqual(['DO', 'E10'])
    })

    it('preserves decimal precision, keeps transport fee out of the price and handles empty documents', () => {
        // CPVC chỉ ghi nhận chuyến xe: giá hóa đơn = đơn giá − CK chốt, không cộng cước.
        const result = summarize([{ productCode: 'DO', qty: decimal('1.234'), unitPrice: decimal('20.15'), discountAmount: decimal('0.12'), transportFeeUnitPrice: decimal('0.25'), taxRate: null }])
        expect(result.estimatedLines[0].netUnitPrice).toBe('20.03')
        expect(result.estimatedLines[0].lineTotal).toBe('24.71702')
        expect(result.estimatedGrandTotal).toBe('24.71702')
        expect(summarize([])).toMatchObject({ estimatedLines: [], estimatedGrandTotal: '0' })
    })
})
