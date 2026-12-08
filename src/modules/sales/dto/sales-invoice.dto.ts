import { Type } from 'class-transformer'
import {
    IsBoolean,
    IsDateString,
    IsEnum,
    IsIn,
    IsInt,
    IsNotEmpty,
    IsNumber,
    IsOptional,
    IsString,
    IsUUID,
    Max,
    MaxLength,
    Min,
    IsArray,
    ArrayMaxSize,
    ValidateNested,
    Matches,
    IsDefined,
} from 'class-validator'
import { InvoiceEnvironment, SalesInvoiceStatus } from '@prisma/client'

/** Exactly one source: a SINGLE order as a whole, or one LOT draw. */
export class InvoiceLineEditDto {
    @IsOptional()
    @IsInt()
    @Min(1)
    @Max(200)
    sourceLineNo?: number

    @IsUUID()
    salesOrderLineId!: string

    @IsOptional()
    @IsUUID()
    salesDeliveryLineId?: string | null

    @IsString()
    @Matches(/^\d{1,16}(?:\.\d{1,6})?$/)
    qty!: string

    @IsString()
    @Matches(/^-?\d{1,16}(?:\.\d{1,8})?$/)
    discountUnitPrice!: string

    @IsOptional()
    @IsBoolean()
    omitted?: boolean
}

export class InvoiceSourceDto {
    @IsOptional()
    @IsUUID()
    salesOrderId?: string

    @IsOptional()
    @IsUUID()
    withdrawalRequestId?: string

    @IsOptional()
    @IsString()
    @Matches(/^[a-f0-9]{64}$/)
    expectedFingerprint?: string

    @IsOptional()
    @IsUUID()
    requestId?: string

    @IsOptional()
    @IsString()
    @MaxLength(1000)
    changeReason?: string

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(200)
    @ValidateNested({ each: true })
    @Type(() => InvoiceLineEditDto)
    lineEdits?: InvoiceLineEditDto[]
}

export class ReviewInvoiceChangeDto {
    @IsUUID()
    changeId!: string

    @IsOptional()
    @IsUUID()
    previousDecisionId?: string | null

    @IsEnum({ CONFIRMED: 'CONFIRMED', REJECTED: 'REJECTED' })
    decision!: 'CONFIRMED' | 'REJECTED'

    @IsOptional()
    @IsString()
    @MaxLength(1000)
    reason?: string
}

export class InvoiceBatchItemDto {
    @IsDefined()
    @ValidateNested()
    @Type(() => InvoiceSourceDto)
    source!: InvoiceSourceDto

    @IsOptional()
    @IsBoolean()
    overrideMissingPurchaseInvoice?: boolean
}

export class CreateInvoiceBatchDto {
    @IsUUID()
    requestId!: string

    @IsArray()
    @ArrayMaxSize(1000)
    @ValidateNested({ each: true })
    @Type(() => InvoiceBatchItemDto)
    items!: InvoiceBatchItemDto[]
}

export class UpdateAdjustReplaceReasonDto {
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(14)
    reasonCode!: number
}

export class CreateAdjustmentInvoiceDto {
    @IsUUID()
    salesOrderAdjustmentId!: string
}

export class InvoiceColumnFiltersDto {
    @IsOptional()
    @IsString()
    @MaxLength(200)
    orderNo?: string

    @IsOptional()
    @IsString()
    @MaxLength(200)
    productKeyword?: string

    @IsOptional()
    @IsDateString()
    orderDateFrom?: string

    @IsOptional()
    @IsDateString()
    orderDateTo?: string

    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    minTotal?: number

    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    maxTotal?: number
}

export class ListSalesInvoicesQueryDto extends InvoiceColumnFiltersDto {
    @IsOptional()
    @IsString()
    @MaxLength(200)
    invoiceNo?: string
    @IsOptional()
    @IsEnum(SalesInvoiceStatus)
    status?: SalesInvoiceStatus

    @IsOptional()
    @IsUUID()
    customerPartyId?: string

    @IsOptional()
    @IsUUID()
    accountantEmployeeId?: string

    @IsOptional()
    @IsUUID()
    salesOrderId?: string

    /** Hóa đơn của một lần rút lô có salesOrderId = null, phải lọc bằng chính phiếu rút. */
    @IsOptional()
    @IsUUID()
    withdrawalRequestId?: string

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page?: number

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    limit?: number
}

/** Sources that have reached the invoicing stage but do not yet have a live original invoice. */
export class ListUnissuedSalesInvoicesQueryDto extends InvoiceColumnFiltersDto {
    @IsOptional()
    @IsUUID()
    customerPartyId?: string

    @IsOptional()
    @IsUUID()
    accountantEmployeeId?: string

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page?: number

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    limit?: number
}

export class CancelSalesInvoiceDto {
    @IsString()
    @MaxLength(1000)
    reason!: string
}

export class IssueSalesInvoiceDto {
    @IsOptional()
    @IsString()
    @Matches(/^[a-f0-9]{64}$/)
    expectedProviderFingerprint?: string

    /** Kế toán xác nhận phát hành đầu ra khi hóa đơn đầu vào đối ứng chưa được ghi sổ. */
    @IsOptional()
    @IsBoolean()
    overrideMissingPurchaseInvoice?: boolean
}

/**
 * Cấu hình nhà cung cấp hóa đơn điện tử. User, mật khẩu, ClientID và ClientSecret để trống =
 * giữ nguyên giá trị đang lưu; màn cấu hình chỉ nhận giá trị đã che nên không thể gửi lại.
 */
export class UpdateInvoiceProviderConfigDto {
    /** Lưu cho môi trường nào — thử nghiệm hay thật. */
    @IsEnum(InvoiceEnvironment)
    environment!: InvoiceEnvironment

    @IsString()
    @IsNotEmpty()
    @MaxLength(255)
    baseUrl!: string

    @IsString()
    @IsNotEmpty()
    @MaxLength(50)
    taxCode!: string

    @IsOptional()
    @IsString()
    @MaxLength(128)
    username?: string

    @IsOptional()
    @IsString()
    @MaxLength(255)
    password?: string

    /** ClientID MISA cấp trên Developer Portal. */
    @IsOptional()
    @IsString()
    @MaxLength(255)
    clientId?: string

    @IsOptional()
    @IsString()
    @MaxLength(500)
    clientSecret?: string

    @IsString()
    @IsNotEmpty()
    @MaxLength(50)
    templateNo!: string

    @IsString()
    @IsNotEmpty()
    @MaxLength(50)
    serial!: string

    /** 2 = MISA ký bằng HSM, 5 = hóa đơn máy tính tiền. */
    @IsOptional()
    @IsInt()
    @IsIn([2, 5])
    signType?: number

    @IsOptional()
    @IsString()
    @MaxLength(50)
    paymentMethod?: string

    /** MISA yêu cầu phát hành tuần tự; đặt quá thấp sẽ bị từ chối vì gọi dồn. */
    @IsOptional()
    @IsInt()
    @Min(0)
    @Max(60_000)
    publishMinGapMs?: number

    /** Dòng thuế áp cho dòng đơn chưa tự chọn. Để trống = xóa mặc định. */
    @IsOptional()
    @IsUUID()
    defaultVatRateId?: string | null

    @IsOptional()
    @IsBoolean()
    mock?: boolean
}

/** Chuyển môi trường đang dùng để phát hành. */
export class ActivateInvoiceEnvironmentDto {
    @IsEnum(InvoiceEnvironment)
    environment!: InvoiceEnvironment
}

/** Bước 2 khi tài khoản MISA bật xác thực 2 bước. */
export class VerifyMisaOtpDto {
    @IsEnum(InvoiceEnvironment)
    environment!: InvoiceEnvironment

    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    userId!: string

    @IsString()
    @Matches(/^\d{4,8}$/)
    code!: string
}

export class MisaTemplatesQueryDto {
    @IsEnum(InvoiceEnvironment)
    environment!: InvoiceEnvironment

    @Type(() => Number)
    @IsInt()
    @Min(2020)
    @Max(2100)
    year!: number
}

export class InvoiceDocumentFileQueryDto {
    @IsIn(['pdf', 'xml'])
    type!: 'pdf' | 'xml'
}
