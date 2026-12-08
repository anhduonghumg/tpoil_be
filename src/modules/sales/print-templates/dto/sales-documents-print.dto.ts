import { Transform, Type } from 'class-transformer'
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator'
import { ORDER_PRINT_KINDS, type OrderPrintKind } from '../sales-print-template.definitions'
import { REPRINT_REASON_KEYS, type ReprintReason } from '../../document-check/document-check.reasons'

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** Đại diện hai bên nhập lúc in; trống thì bên mình lấy theo người phụ trách khách, bên khách in dòng chấm. */
export class RepresentativeOverrideDto {
    @IsOptional() @IsString() @MaxLength(120) repAName?: string
    @IsOptional() @IsString() @MaxLength(120) repATitle?: string
    @IsOptional() @IsString() @MaxLength(120) repBName?: string
    @IsOptional() @IsString() @MaxLength(120) repBTitle?: string
    /** Mẫu in ("SYSTEM" = mẫu hệ thống); trống = mẫu đang dùng của khách. */
    @IsOptional() @IsString() templateId?: string
}

export class DebtReconciliationPrintQueryDto extends RepresentativeOverrideDto {
    @IsUUID() customerPartyId!: string
    @Matches(DAY) dateFrom!: string
    @Matches(DAY) dateTo!: string
    /** Ngày lập biên bản; trống = hôm nay. */
    @IsOptional() @Matches(DAY) documentDate?: string
}

export class LotDeliveryPrintQueryDto extends RepresentativeOverrideDto {
    @IsUUID() invoiceId!: string
}

export class CustomerLotInvoicesQueryDto {
    @IsUUID() customerPartyId!: string
}

/** Điều kiện lọc đơn của khách, dùng chung cho danh sách, in đơn và bảng kê để ba nơi luôn ra cùng một tập đơn. */
export class CustomerOrdersFilterDto {
    @IsUUID() customerPartyId!: string

    /** Các loại đơn; trên URL cách nhau bằng dấu phẩy. */
    @Transform(({ value }) => (typeof value === 'string' ? value.split(',').filter(Boolean) : value))
    @IsArray()
    @ArrayMinSize(1)
    @IsIn(ORDER_PRINT_KINDS, { each: true })
    kinds!: OrderPrintKind[]

    @Matches(DAY) dateFrom!: string
    @Matches(DAY) dateTo!: string

    /** Tìm theo số đơn hoặc biển số xe. */
    @IsOptional() @IsString() @MaxLength(60) keyword?: string

    /** Kèm đơn nháp và chờ duyệt; mặc định chỉ đơn đã duyệt. */
    @IsOptional()
    @Transform(({ value }) => value === true || value === 'true')
    @IsBoolean()
    includeUnapproved?: boolean
}

export class CustomerOrdersForPrintQueryDto extends CustomerOrdersFilterDto {
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number
}

export class PrintCustomerOrdersDto extends CustomerOrdersFilterDto {
    /** Chỉ in các đơn này (vẫn phải khớp điều kiện lọc, trừ từ khóa); trống = in tất cả. */
    @IsOptional() @IsArray() @ArrayMaxSize(300) @IsUUID(undefined, { each: true }) ids?: string[]
    /** Phần thứ mấy khi số đơn vượt một file (từ 1). */
    @IsOptional() @IsInt() @Min(1) part?: number
    /** Chỉ dùng khi in một loại đơn. */
    @IsOptional() @IsString() templateId?: string
    /** In lại đơn đã in / đã gửi khách: lý do (xem Theo dõi chứng từ). */
    @IsOptional() @IsIn(REPRINT_REASON_KEYS) reason?: ReprintReason
    @IsOptional() @IsString() @MaxLength(500) note?: string
}

export class OrderListPrintQueryDto extends CustomerOrdersFilterDto {
    @IsOptional() @IsString() @MaxLength(120) repAName?: string
    @IsOptional() @IsString() @MaxLength(120) repATitle?: string
    @IsOptional() @IsString() @MaxLength(120) repBName?: string
    @IsOptional() @IsString() @MaxLength(120) repBTitle?: string
    @IsOptional() @IsString() templateId?: string
}
