import { calculateHaiLinhInvoice, HAI_LINH_DEFAULTS, sumHaiLinhInvoices } from './hai-linh-pricing'

/**
 * Số liệu lấy nguyên từ bảng tính của Hải Linh:
 *  - docs/29.Giá lô 2K DO bill 02.08.2026 .xlsx
 *  - docs/29. 2K E10 bill 02.08.xlsx (7 hóa đơn)
 *  - docs/TE251200028HAILINH.pdf trang 15 (bảng chính thức đã ký, lô DO bill 01/01/2026)
 */
describe('Bảng giá chính thức Hải Linh', () => {
    it('DO bill 02/08/2026: khớp Excel từng đồng', () => {
        const r = calculateHaiLinhInvoice(
            { ...HAI_LINH_DEFAULTS.DO, premiumUsdPerBbl: 3.05 },
            { mopsUsdPerBbl: 151.672, fxRate: 26280, billBbl: 37445.213, tankActualLiter: 6045898, tankV15Liter: 5932460 },
            { qtyActual: 2_000_000, stabilizationVndPerLiter: -1000, bnQtyActual: 0, receivedV15: 1966259, provisionalAmountBeforeVat: 51_320_000_000 },
        )
        const row = (code: string) => r.rows.find((x) => x.code === code)!.value
        expect(row('goods')).toBeCloseTo(50424554309.53028, 2)
        expect(row('freight')).toBeCloseTo(315300068.9584641, 4)
        expect(r.costVnd).toBeCloseTo(49009854378.48875, 2)
        expect(r.unitVndPerV15).toBeCloseTo(24973.5331073292, 6)
        expect(r.amountBeforeVat).toBe(49_104_434_234)
        expect(r.vatAmount).toBe(0)
        expect(r.diffBeforeVat).toBe(49_104_434_234 - 51_320_000_000) // −2.215.565.766
    })

    describe('E10 bill 02/08/2026: 7 hóa đơn', () => {
        const params = { ...HAI_LINH_DEFAULTS.E10, premiumUsdPerBbl: 3.05 }
        const cargo = { mopsUsdPerBbl: 113.951, fxRate: 26280, billBbl: 38085.07, tankActualLiter: 6178125, tankV15Liter: 6028629 }
        // [số HĐ, lít, quỹ bình ổn đ/l, lít về Bắc Ninh, lít 15 thực nhận, tạm tính trước VAT, giá vốn Excel, tiền Excel]
        const invoices: Array<[string, number, number, number, number, number, number, number]> = [
            ['7600', 500000, -500, 0, 490353, 10565000000, 10364201543.418564, 10416377803],
            ['7615', 300000, -500, 0, 294320, 6339000000, 6218520926.051138, 6252125132],
            ['7616', 200000, -500, 200000, 196209, 4226000000, 4173458395.145203, 4195918639],
            ['8029', 400000, 200, 0, 391855, 8452000000, 8571361234.734851, 8605126146],
            ['8052', 300000, 200, 0, 294056, 6339000000, 6428520926.051138, 6457462516],
            ['8081', 100000, 200, 100000, 97922.57, 2113000000, 2156729197.572602, 2164314964],
            ['8087', 200000, 0, 200000, 196635, 4226000000, 4273458395.145203, 4305785078],
        ]
        const results = invoices.map(([, qty, qbo, bn, received, prov]) =>
            calculateHaiLinhInvoice(params, cargo, {
                qtyActual: qty,
                stabilizationVndPerLiter: qbo,
                bnQtyActual: bn,
                receivedV15: received,
                ethanolVndPerV15: 20850,
                provisionalAmountBeforeVat: prov,
            }),
        )

        it.each(invoices.map((inv, i) => [inv[0], i] as const))('hóa đơn %s khớp Excel', (_no, i) => {
            const [, , , , , , cost, amount] = invoices[i]
            expect(results[i].costVnd).toBeCloseTo(cost, 2)
            expect(results[i].amountBeforeVat).toBe(amount)
        })

        it('cộng 7 hóa đơn = cột J', () => {
            const sum = sumHaiLinhInvoices(
                results,
                invoices.map((x) => x[1]),
            )
            expect(sum.qty).toBe(2_000_000)
            expect(sum.amountBeforeVat).toBe(42_397_110_278)
            expect(sum.diffBeforeVat).toBe(137_110_278)
            expect(sum.unitVndPerLiter).toBeCloseTo(21198.5551, 4)
        })
    })

    it('DO bill 01/01/2026 (TE251200028): khớp bảng đã ký từng đồng', () => {
        // Thông số phụ lục 87.2025: premium 1,1; cước Bình Sơn – Hải Phòng 200 đ/L15; BVMT 1.000 đ/l; VAT 8%; 1 triệu lít về Bắc Ninh.
        const r = calculateHaiLinhInvoice(
            { ...HAI_LINH_DEFAULTS.DO, premiumUsdPerBbl: 1.1, freightVndPerV15: 200, envTaxVndPerLiter: 1000, vatRate: 0.08 },
            { mopsUsdPerBbl: 79.187, fxRate: 26381, billBbl: 37915.828, tankActualLiter: 6076853, tankV15Liter: 6007011 },
            { qtyActual: 2_000_000, stabilizationVndPerLiter: 0, bnQtyActual: 1_000_000, receivedV15: 1982268, provisionalAmountBeforeVat: 29_907_400_000 },
        )
        // Bảng in: giá vốn 29.267.006.587; tiền 29.344.827.287; tổng 31.692.413.470; HĐ điều chỉnh −562.572.713.
        expect(Math.abs(r.costVnd - 29_267_006_587)).toBeLessThan(1)
        expect(r.amountBeforeVat).toBe(29_344_827_287)
        expect(r.totalAmount).toBe(31_692_413_470)
        expect(r.diffBeforeVat).toBe(-562_572_713)
        expect(r.unitVndPerLiter).toBeCloseTo(14672.41, 2)
    })
})
