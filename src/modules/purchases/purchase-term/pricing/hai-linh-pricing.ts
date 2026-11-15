/**
 * Bảng tính giá chính thức kiểu Hải Linh (TERM mua lại một phần hàng trên tàu của NCC, nhận tại kho NCC).
 *
 * Khác kiểu chuẩn (STS): tiền hàng tính cho CẢ TÀU (số thùng theo bill) rồi chia theo lượng lên bồn cả tàu,
 * nhân với phần Thiên Phúc mua (quy về lít 15 theo tỷ lệ bồn, cộng hao hụt), cộng phí thuê kho, cước,
 * lợi nhuận biên..., cuối cùng tính tiền theo lít 15 thực nhận của từng hóa đơn.
 *
 * Bám đúng công thức trong file Excel của Hải Linh (docs/29.Giá lô 2K DO..., docs/29. 2K E10...).
 * Tính bằng số thực (double) như Excel để ra đúng từng đồng; chỉ làm tròn tiền ở dòng cuối.
 */

export type HaiLinhProduct = 'DO' | 'E10'

/** Thông số theo phụ lục / loại hàng. Đổi được từng lô. */
export interface HaiLinhParams {
    product: HaiLinhProduct
    premiumUsdPerBbl: number
    /** Thuế TTĐB trên (MOPS + premium): dầu 0, xăng 10%. */
    specialTaxRate: number
    /** Chia tiền cả tàu theo lít thực tế (DO) hay lít 15 (E10) lên bồn. */
    priceBasis: 'ACTUAL' | 'V15'
    /** Hao hụt tồn chứa + xuất hàng cộng vào lượng mua: DO 0,1% + 0,015%; E10 0,17% + 0,13%. */
    lossRate: number
    /** Tỷ lệ cồn trong thành phẩm (E10: 10%), phần còn lại là xăng nền. */
    ethanolRatio: number
    /** Cước nhà máy → kho Hải Phòng, đ/lít 15. */
    freightVndPerV15: number
    /** Hao hụt vận chuyển tàu cộng vào lượng tính cước: DO 0,3%, E10 0,38%. */
    freightLossRate: number
    /** E10: chỉ xăng nền đi tàu nên cước chỉ tính trên phần nền. */
    freightOnBaseOnly: boolean
    storageFeeVndPerLiter: number
    marginVndPerLiter: number
    /** Phí pha chế thành phẩm E10, đ/lít thực tế. */
    blendFeeVndPerLiter: number
    /** Cước Hải Phòng → Bắc Ninh, đ/lít thực tế, ĐÃ gồm VAT (bảng tính tách VAT ra). */
    bnFreightVndPerLiter: number
    bnFreightVatRate: number
    /** Thuế BVMT, đ/lít thực tế (theo kỳ, có lúc 0). */
    envTaxVndPerLiter: number
    /** VAT của hóa đơn (0 khi không kê khai tính nộp). */
    vatRate: number
}

/** Số liệu chung của chuyến tàu (cả tàu, mọi khách của NCC). */
export interface HaiLinhCargo {
    mopsUsdPerBbl: number
    fxRate: number
    /** Số thùng cả tàu theo bill (phiếu xuất nhà máy). */
    billBbl: number
    /** Lượng cả tàu lên bồn NCC. */
    tankActualLiter: number
    tankV15Liter: number
}

/** Một hóa đơn / đợt xuất của NCC cho Thiên Phúc. */
export interface HaiLinhInvoiceInput {
    /** Lít thực tế trên hóa đơn. */
    qtyActual: number
    /** Quỹ bình ổn theo ngày hóa đơn, đ/lít: chi = âm, trích = dương. */
    stabilizationVndPerLiter: number
    /** Lít thực tế giao về Bắc Ninh (0 nếu giao tại Hải Phòng). */
    bnQtyActual: number
    /** Lít 15 thực nhận (số NCC xuất thực cho Thiên Phúc). */
    receivedV15: number
    /** Giá cồn, đ/lít 15 (E10). */
    ethanolVndPerV15?: number
    /** Tiền tạm tính trước VAT của hóa đơn (để ra chênh lệch). */
    provisionalAmountBeforeVat?: number
}

export interface HaiLinhRow {
    code: string
    label: string
    unit: string
    value: number
    /** Dòng kết quả quan trọng: in đậm. */
    strong?: boolean
}

export interface HaiLinhResult {
    rows: HaiLinhRow[]
    /** Lít 15 phần mua (chưa hao hụt) và kèm hao hụt. */
    purchaseV15: number
    purchaseV15WithLoss: number
    costVnd: number
    unitVndPerV15: number
    amountBeforeVat: number
    vatAmount: number
    totalAmount: number
    /** Đơn giá hóa đơn (trước VAT) trên lít thực tế. */
    unitVndPerLiter: number
    /** Chênh lệch so với tạm tính (trước VAT); dương = Thiên Phúc trả thêm. */
    diffBeforeVat: number | null
}

/** Thông số mặc định theo lô bill 02/08/2026 (phụ lục có thể khác: premium, cước, thuế...). */
export const HAI_LINH_DEFAULTS: Record<HaiLinhProduct, Omit<HaiLinhParams, 'premiumUsdPerBbl'>> = {
    DO: {
        product: 'DO',
        specialTaxRate: 0,
        priceBasis: 'ACTUAL',
        lossRate: 0.001 + 0.00015,
        ethanolRatio: 0,
        freightVndPerV15: 160,
        freightLossRate: 0.003,
        freightOnBaseOnly: false,
        storageFeeVndPerLiter: 85,
        marginVndPerLiter: 50,
        blendFeeVndPerLiter: 0,
        bnFreightVndPerLiter: 150,
        bnFreightVatRate: 0.08,
        envTaxVndPerLiter: 0,
        vatRate: 0,
    },
    E10: {
        product: 'E10',
        specialTaxRate: 0.1,
        priceBasis: 'V15',
        lossRate: 0.0017 + 0.0013,
        ethanolRatio: 0.1,
        freightVndPerV15: 160,
        freightLossRate: 0.0038,
        freightOnBaseOnly: true,
        storageFeeVndPerLiter: 85,
        marginVndPerLiter: 50,
        blendFeeVndPerLiter: 90,
        bnFreightVndPerLiter: 150,
        bnFreightVatRate: 0.08,
        envTaxVndPerLiter: 0,
        vatRate: 0,
    },
}

export function calculateHaiLinhInvoice(params: HaiLinhParams, cargo: HaiLinhCargo, invoice: HaiLinhInvoiceInput): HaiLinhResult {
    const p = params
    const q = invoice.qtyActual
    const isE10 = p.ethanolRatio > 0

    // 1. Tiền hàng cả tàu.
    const priceUsd = cargo.mopsUsdPerBbl + p.premiumUsdPerBbl
    const specialTaxUsd = priceUsd * p.specialTaxRate
    const unitUsd = priceUsd + specialTaxUsd
    const cargoUsd = cargo.billBbl * unitUsd
    const cargoVnd = cargoUsd * cargo.fxRate

    // 2. Đơn giá cả tàu chia theo lượng lên bồn.
    const unitPerActual = cargoVnd / cargo.tankActualLiter
    const unitPerV15 = cargoVnd / cargo.tankV15Liter

    // 3. Phần mua: quy lít 15 theo tỷ lệ bồn, cộng hao hụt tồn chứa + xuất.
    const purchaseV15 = (q / cargo.tankActualLiter) * cargo.tankV15Liter
    const purchaseV15WithLoss = purchaseV15 + purchaseV15 * p.lossRate
    const purchaseActualWithLoss = q + q * p.lossRate
    const storageLossV15 = purchaseV15WithLoss * p.lossRate

    // 4. Tiền hàng phần mua.
    const baseV15 = isE10 ? purchaseV15WithLoss * (1 - p.ethanolRatio) : purchaseV15WithLoss
    const ethanolV15 = isE10 ? purchaseV15WithLoss - baseV15 : 0
    const ethanolPrice = invoice.ethanolVndPerV15 ?? 0
    const goodsVnd = isE10
        ? (p.priceBasis === 'V15' ? unitPerV15 : unitPerActual) * baseV15 + ethanolV15 * ethanolPrice
        : p.priceBasis === 'V15'
          ? purchaseV15WithLoss * unitPerV15
          : purchaseActualWithLoss * unitPerActual

    // 5. Phí và thuế.
    const stabilizationVnd = invoice.stabilizationVndPerLiter * q
    const envTaxVnd = p.envTaxVndPerLiter * q
    const storageFeeVnd = q * p.storageFeeVndPerLiter
    const marginVnd = q * p.marginVndPerLiter
    const freightBase = p.freightOnBaseOnly ? baseV15 : purchaseV15WithLoss
    const freightVnd = (freightBase + freightBase * p.freightLossRate) * p.freightVndPerV15
    const bnFreightVnd = invoice.bnQtyActual * p.bnFreightVndPerLiter
    const blendFeeVnd = q * p.blendFeeVndPerLiter
    const costVnd =
        goodsVnd + stabilizationVnd + envTaxVnd + storageFeeVnd + marginVnd + freightVnd + blendFeeVnd + bnFreightVnd / (1 + p.bnFreightVatRate)

    // 6. Đơn giá lít 15, tiền theo lít 15 thực nhận.
    const unitVndPerV15 = costVnd / (purchaseV15WithLoss - storageLossV15)
    const amountBeforeVat = Math.round(unitVndPerV15 * invoice.receivedV15)
    const vatAmount = Math.round(amountBeforeVat * p.vatRate)
    const totalAmount = amountBeforeVat + vatAmount
    const unitVndPerLiter = amountBeforeVat / q
    const diffBeforeVat = invoice.provisionalAmountBeforeVat === undefined ? null : amountBeforeVat - invoice.provisionalAmountBeforeVat

    const rows: HaiLinhRow[] = [
        { code: 'mops', label: 'Giá Platts tính theo MOPS', unit: 'USD/thùng', value: cargo.mopsUsdPerBbl },
        { code: 'premium', label: 'Premium', unit: 'USD/thùng', value: p.premiumUsdPerBbl },
        { code: 'price', label: 'Giá bán (P)', unit: 'USD/thùng', value: priceUsd },
        { code: 'specialTax', label: 'Thuế TTĐB', unit: 'USD/thùng', value: specialTaxUsd },
        { code: 'unitUsd', label: 'Đơn giá bán', unit: 'USD/thùng', value: unitUsd },
        { code: 'billBbl', label: 'Số lượng (thùng) cả tàu theo bill', unit: 'Thùng', value: cargo.billBbl },
        { code: 'cargoUsd', label: 'Tổng số tiền thanh toán', unit: 'USD', value: cargoUsd },
        { code: 'fx', label: 'Tỷ giá VCB bán ra', unit: 'VND', value: cargo.fxRate },
        { code: 'cargoVnd', label: 'Số tiền thanh toán cả tàu (trước VAT)', unit: 'VND', value: cargoVnd },
        { code: 'tankActual', label: 'Số lượng hàng lên bồn', unit: 'Lít TT', value: cargo.tankActualLiter },
        { code: 'tankV15', label: 'Số lượng hàng lên bồn', unit: 'Lít 15', value: cargo.tankV15Liter },
        p.priceBasis === 'V15'
            ? { code: 'unitPerV15', label: isE10 ? 'Đơn giá bán xăng nền / lít 15' : 'Đơn giá bán / lít 15', unit: 'đ/L15', value: unitPerV15 }
            : { code: 'unitPerActual', label: 'Đơn giá bán / lít thực tế', unit: 'đ/Ltt', value: unitPerActual },
        { code: 'purchaseActual', label: 'Số lít thực tế đặt mua (kèm hao hụt)', unit: 'Lít TT', value: purchaseActualWithLoss },
        { code: 'purchaseV15', label: 'Số hàng lít 15 (kèm hao hụt)', unit: 'Lít 15', value: purchaseV15WithLoss },
        ...(isE10
            ? [
                  { code: 'baseV15', label: 'Số lượng xăng nền theo lít 15', unit: 'Lít 15', value: baseV15 },
                  { code: 'ethanolV15', label: 'Số lượng cồn theo lít 15', unit: 'Lít 15', value: ethanolV15 },
                  { code: 'ethanolPrice', label: 'Đơn giá bán cồn / lít 15', unit: 'đ/L15', value: ethanolPrice },
              ]
            : []),
        { code: 'storageLoss', label: 'Hao hụt tồn chứa, xuất hàng', unit: 'Lít 15', value: storageLossV15 },
        { code: 'goods', label: 'Số tiền theo lượng đặt mua (trước VAT)', unit: 'VND', value: goodsVnd },
        { code: 'stabilization', label: 'Quỹ bình ổn giá', unit: 'VND', value: stabilizationVnd },
        { code: 'envTax', label: 'Thuế bảo vệ môi trường (trước VAT)', unit: 'VND', value: envTaxVnd },
        { code: 'storageFee', label: 'Phí thuê kho', unit: 'VND', value: storageFeeVnd },
        { code: 'margin', label: 'Lợi nhuận biên', unit: 'VND', value: marginVnd },
        { code: 'freight', label: 'Cước vận chuyển nhà máy – Hải Phòng', unit: 'VND', value: freightVnd },
        { code: 'bnFreight', label: 'Cước vận chuyển về Bắc Ninh (đã VAT)', unit: 'VND', value: bnFreightVnd },
        ...(isE10 ? [{ code: 'blendFee', label: 'Phí pha chế thành phẩm E10', unit: 'VND', value: blendFeeVnd }] : []),
        { code: 'cost', label: 'Tổng giá vốn', unit: 'VND', value: costVnd, strong: true },
        { code: 'unitPerV15Final', label: 'Đơn giá theo lít 15', unit: 'đ/L15', value: unitVndPerV15 },
        { code: 'receivedV15', label: 'Số lượng lít 15 thực nhận', unit: 'Lít 15', value: invoice.receivedV15 },
        { code: 'amount', label: 'Cộng tiền thanh toán (chưa VAT)', unit: 'VND', value: amountBeforeVat, strong: true },
        { code: 'vat', label: 'Thuế GTGT', unit: 'VND', value: vatAmount },
        { code: 'total', label: 'Tổng tiền thanh toán', unit: 'VND', value: totalAmount, strong: true },
        { code: 'unitPerLiter', label: 'Đơn giá (chưa VAT)', unit: 'đ/Ltt', value: unitVndPerLiter },
    ]

    return {
        rows,
        purchaseV15,
        purchaseV15WithLoss,
        costVnd,
        unitVndPerV15,
        amountBeforeVat,
        vatAmount,
        totalAmount,
        unitVndPerLiter,
        diffBeforeVat,
    }
}

/** Cộng các hóa đơn của một hồ sơ (như cột J trong bảng tính E10). */
export function sumHaiLinhInvoices(results: HaiLinhResult[], qtys: number[]) {
    const amountBeforeVat = results.reduce((t, r) => t + r.amountBeforeVat, 0)
    const vatAmount = results.reduce((t, r) => t + r.vatAmount, 0)
    const qty = qtys.reduce((t, x) => t + x, 0)
    const diffs = results.map((r) => r.diffBeforeVat)
    return {
        qty,
        amountBeforeVat,
        vatAmount,
        totalAmount: amountBeforeVat + vatAmount,
        unitVndPerLiter: qty ? amountBeforeVat / qty : 0,
        diffBeforeVat: diffs.every((d) => d !== null) ? diffs.reduce((t, d) => t + (d as number), 0) : null,
    }
}
