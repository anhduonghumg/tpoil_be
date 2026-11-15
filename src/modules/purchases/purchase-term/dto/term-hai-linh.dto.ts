import { Type } from 'class-transformer'
import { IsBoolean, IsDateString, IsIn, IsNumber, IsOptional, IsString, IsUUID, Max, Min, ValidateNested } from 'class-validator'

/** Thông số phụ lục kiểu Hải Linh; ô nào bỏ trống thì lấy mặc định theo loại hàng. */
export class HaiLinhParamsDto {
    @IsOptional() @IsIn(['DO', 'E10']) product?: 'DO' | 'E10'
    @IsOptional() @IsNumber() premiumUsdPerBbl?: number
    @IsOptional() @IsNumber() @Min(0) @Max(1) specialTaxRate?: number
    @IsOptional() @IsIn(['ACTUAL', 'V15']) priceBasis?: 'ACTUAL' | 'V15'
    @IsOptional() @IsNumber() @Min(0) @Max(0.1) lossRate?: number
    @IsOptional() @IsNumber() @Min(0) @Max(1) ethanolRatio?: number
    @IsOptional() @IsNumber() @Min(0) freightVndPerV15?: number
    @IsOptional() @IsNumber() @Min(0) @Max(0.1) freightLossRate?: number
    @IsOptional() @IsBoolean() freightOnBaseOnly?: boolean
    @IsOptional() @IsNumber() @Min(0) storageFeeVndPerLiter?: number
    @IsOptional() @IsNumber() marginVndPerLiter?: number
    @IsOptional() @IsNumber() @Min(0) blendFeeVndPerLiter?: number
    @IsOptional() @IsNumber() @Min(0) bnFreightVndPerLiter?: number
    @IsOptional() @IsNumber() @Min(0) @Max(1) bnFreightVatRate?: number
    @IsOptional() @IsNumber() envTaxVndPerLiter?: number
    @IsOptional() @IsNumber() @Min(0) @Max(1) vatRate?: number
    /** Phụ lục cho bên mua chọn 2 phương án giá sau khi có giá chính thức (in mục 6 trên đề nghị mua hàng). */
    @IsOptional() @IsBoolean() priceChoice?: boolean
}

export class UpdateTermPricingSetupDto {
    @IsOptional() @ValidateNested() @Type(() => HaiLinhParamsDto) params?: HaiLinhParamsDto

    @IsOptional() @IsNumber() retailPriceVndPerLiter?: number | null
    @IsOptional() @IsNumber() provisionalDiscountVndPerLiter?: number | null
    @IsOptional() @IsIn(['DISCOUNT', 'OFFICIAL', null]) priceOption?: 'DISCOUNT' | 'OFFICIAL' | null

    @IsOptional() @IsString() appendixNo?: string | null
    /** Gắn hồ sơ vào nhóm đề nghị mua hàng (id hồ sơ đầu nhóm). */
    @IsOptional() @IsUUID() orderGroupId?: string | null
    @IsOptional() @IsString() cargoVesselName?: string | null
    @IsOptional() @IsDateString() cargoBillDate?: string | null
    @IsOptional() @IsNumber() cargoMopsUsdPerBbl?: number | null
    @IsOptional() @IsNumber() cargoFxRate?: number | null
    @IsOptional() @IsDateString() cargoFxDate?: string | null
    @IsOptional() @IsNumber() cargoBillBbl?: number | null
    @IsOptional() @IsNumber() cargoBillV15Liter?: number | null
    @IsOptional() @IsNumber() cargoBillActualLiter?: number | null
    @IsOptional() @IsNumber() cargoTankActualLiter?: number | null
    @IsOptional() @IsNumber() cargoTankV15Liter?: number | null
}

export class UpsertTermSupplierInvoiceDto {
    /** Gắn phiếu giao nhận: các ô lượng / kho bỏ trống thì lấy từ phiếu. */
    @IsOptional() @IsUUID() goodsReceiptId?: string | null
    @IsOptional() @IsString() invoiceSymbol?: string | null
    @IsOptional() @IsString() invoiceNo?: string | null
    @IsOptional() @IsDateString() invoiceDate?: string | null
    @IsOptional() @IsUUID() warehouseId?: string | null
    @IsOptional() @IsNumber() @Min(0) qtyActual?: number
    @IsOptional() @IsNumber() @Min(0) receivedV15?: number | null
    @IsOptional() @IsNumber() @Min(0) bnQtyActual?: number
    @IsOptional() @IsNumber() stabilizationVndPerLiter?: number
    @IsOptional() @IsNumber() @Min(0) ethanolVndPerV15?: number | null
    @IsOptional() @IsNumber() provisionalAmountBeforeVat?: number | null
    @IsOptional() @IsNumber() provisionalVatAmount?: number | null
    @IsOptional() @IsString() adjustmentInvoiceNo?: string | null
    @IsOptional() @IsDateString() adjustmentInvoiceDate?: string | null
    @IsOptional() @IsString() note?: string | null
}

/**
 * Bảng chính thức kiểu Hải Linh (cả lô): thông số phụ lục + số liệu tàu (lưu vào hồ sơ) và số liệu lô của Thiên Phúc.
 * Dùng chung cho xem trước (tính ngay theo số đang nhập) và lưu bảng chính thức.
 */
export class HaiLinhFinalDto extends UpdateTermPricingSetupDto {
    /** Lít thực tế mua (theo hóa đơn L1). Trống = theo phiếu giao nhận / số đặt. */
    @IsOptional() @IsNumber() @Min(0) qtyActual?: number | null
    /** Lít 15 thực nhận. Trống = cộng từ phiếu giao nhận. */
    @IsOptional() @IsNumber() @Min(0) receivedV15?: number | null
    /** Lít giao về Bắc Ninh. Trống = theo kho của phiếu giao nhận. */
    @IsOptional() @IsNumber() @Min(0) bnQtyActual?: number | null
    /** Quỹ bình ổn đ/lít (chi = âm, trích = dương). */
    @IsOptional() @IsNumber() stabilizationVndPerLiter?: number | null
    /** Giá cồn đ/lít 15 (xăng E10). */
    @IsOptional() @IsNumber() @Min(0) ethanolVndPerV15?: number | null
}
