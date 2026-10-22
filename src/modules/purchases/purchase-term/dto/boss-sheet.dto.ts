import { Type } from 'class-transformer'
import { IsArray, IsDateString, IsNumber, IsOptional, IsString, ValidateNested } from 'class-validator'

import { TermPricingPriceDayInputDto } from './calculate-term-pricing.dto'

/**
 * Ô nhập của Bảng sếp. Số lượng không nhập ở đây: lấy toàn bộ từ phiếu giao nhận đã xác nhận
 * (số thùng tại nhà máy, bill L/L15, lên bồn L/L15, rút tạm tính).
 */
export class TermBossSheetDto {
    @IsOptional()
    @IsDateString()
    billDate?: string

    /** 11 ngày Platts quanh ngày bill (5 ngày trước, ngày bill, 5 ngày sau). */
    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => TermPricingPriceDayInputDto)
    priceDays?: TermPricingPriceDayInputDto[]

    @IsOptional()
    @IsNumber()
    premiumUsdPerBbl?: number

    @IsOptional()
    @IsNumber()
    specialConsumptionTaxUsdPerBbl?: number

    @IsOptional()
    @IsDateString()
    fxRateDate?: string

    /** Tỷ giá VCB chính thức. */
    @IsOptional()
    @IsNumber()
    fxRate?: number

    /** Phí môi trường (VNĐ). */
    @IsOptional()
    @IsNumber()
    envFeeVnd?: number

    /** Phí giám định + bảo hiểm (VNĐ). */
    @IsOptional()
    @IsNumber()
    inspectionInsuranceVnd?: number

    /** Quỹ bình ổn, đ/lít theo số lượng mua tại bill: dương là trích (cộng), âm là chi (trừ). */
    @IsOptional()
    @IsNumber()
    fundVndPerLiter?: number

    /** Phí LN biên, đ/lít theo số lượng mua tại bill. */
    @IsOptional()
    @IsNumber()
    marginFeeVndPerLiter?: number

    /** Thuế GTGT (%) trên tổng tiền trước thuế. */
    @IsOptional()
    @IsNumber()
    vatRate?: number

    /** Phí vận chuyển, đ/lít theo lượng lên bồn L15. */
    @IsOptional()
    @IsNumber()
    transportFeeVndPerLiter?: number

    /** Thuê kho, đ/lít theo lượng lên bồn L15. */
    @IsOptional()
    @IsNumber()
    storageFeeVndPerLiter?: number

    /** % hao hụt rút hàng của kho; bỏ trống thì lấy theo bảng tỷ lệ hao hụt kho (dầu/xăng). */
    @IsOptional()
    @IsNumber()
    withdrawLossRatePercent?: number

    /** Ngày lấy giá bán lẻ trên bảng giá (chỉ lưu lại để biết nguồn). */
    @IsOptional()
    @IsDateString()
    retailPriceDate?: string

    /** Hai giá bán lẻ so với giá thanh toán theo lít thực tế. */
    @IsOptional()
    @IsNumber()
    retailPriceVndPerLiter?: number

    @IsOptional()
    @IsNumber()
    retailPrice2VndPerLiter?: number

    /** Giá bán lẻ so với giá thanh toán theo V15. */
    @IsOptional()
    @IsNumber()
    retailPriceV15VndPerLiter?: number

    @IsOptional()
    @IsString()
    note?: string
}
