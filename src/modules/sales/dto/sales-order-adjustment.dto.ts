import { Type } from 'class-transformer'
import {
    ArrayMinSize,
    IsArray,
    IsDateString,
    IsIn,
    IsInt,
    IsNumber,
    Max,
    IsOptional,
    IsString,
    IsUUID,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator'

export class CreateSalesOrderAdjustmentLineDto {
    @IsUUID()
    salesOrderLineId!: string

    @IsOptional()
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 6 })
    @Min(0.000001)
    adjustedQty?: number

    @IsOptional()
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 8 })
    @Min(0)
    adjustedUnitPrice?: number
}

export class CreateSalesOrderAdjustmentDto {
    @IsUUID()
    salesOrderId!: string

    @IsString()
    reason!: string

    @IsArray()
    @ArrayMinSize(1)
    @ValidateNested({ each: true })
    @Type(() => CreateSalesOrderAdjustmentLineDto)
    lines!: CreateSalesOrderAdjustmentLineDto[]

    /** Xe / lái xe cho lần xuất bổ sung (khi tăng lượng sau xuất); trống = theo lệnh xuất gốc. */
    @IsOptional()
    @IsString()
    @MaxLength(30)
    supplementaryVehiclePlate?: string

    @IsOptional()
    @IsString()
    @MaxLength(200)
    supplementaryDriverName?: string
}

export class InvoiceCorrectionLineDto {
    @IsUUID()
    salesOrderLineId!: string

    /** Số lượng đúng trên hóa đơn sau xử lý. */
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 6 })
    @Min(0)
    qty!: number

    /** Đơn giá bán đúng theo đơn (chưa gồm cước vận chuyển, trước chiết khấu). */
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 8 })
    @Min(0)
    unitPrice!: number
}

export class InvoiceCorrectionDescriptionDto {
    @Type(() => Number)
    @IsNumber()
    lineNo!: number

    @IsString()
    @MaxLength(500)
    description!: string
}

/** "Xử lý hóa đơn" trên màn hóa đơn: lập hóa đơn điều chỉnh hoặc thay thế như meInvoice. */
export class CreateInvoiceCorrectionDto {
    @IsUUID()
    invoiceId!: string

    @IsIn(['ADJUSTMENT', 'REPLACEMENT'])
    mode!: 'ADJUSTMENT' | 'REPLACEMENT'

    @IsString()
    @MaxLength(1000)
    reason!: string

    /** Mã lý do theo quy định CQT (1–14), gửi MISA ở AdjustReplaceReasonCode. Bỏ trống = 13. */
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(14)
    reasonCode?: number

    @IsOptional()
    @IsString()
    @MaxLength(100)
    agreementNo?: string

    @IsOptional()
    @IsDateString()
    agreementDate?: string

    @IsOptional()
    @IsString()
    @MaxLength(500)
    buyerName?: string

    @IsOptional()
    @IsString()
    @MaxLength(50)
    buyerTaxCode?: string

    @IsOptional()
    @IsString()
    @MaxLength(500)
    buyerAddress?: string

    @IsOptional()
    @IsString()
    @MaxLength(200)
    buyerEmail?: string

    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => InvoiceCorrectionLineDto)
    lines?: InvoiceCorrectionLineDto[]

    /** Chỉ dùng cho hóa đơn thay thế: tên hàng sửa theo số dòng hóa đơn cũ. */
    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => InvoiceCorrectionDescriptionDto)
    descriptions?: InvoiceCorrectionDescriptionDto[]
}

export class DecideSalesOrderAdjustmentDto {
    @IsOptional()
    @IsString()
    note?: string
}
