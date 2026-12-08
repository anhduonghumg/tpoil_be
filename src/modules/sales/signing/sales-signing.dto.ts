import { Type } from 'class-transformer'
import {
    ArrayMaxSize,
    ArrayMinSize,
    IsArray,
    IsIn,
    IsInt,
    IsObject,
    IsOptional,
    IsString,
    IsUUID,
    Matches,
    Max,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator'
import { PrintCustomerOrdersDto } from '../print-templates/dto/sales-documents-print.dto'

export const SIGNABLE_TYPES = ['SALES_ORDER', 'ORDER_LIST', 'CONSIGNMENT_STATEMENT', 'DEBT_RECONCILIATION', 'LOT_DELIVERY_LIST'] as const

export class SignNowDto {
    @IsUUID() certificateId!: string
    @IsOptional() @IsString() @Matches(/^\d{4,10}$/, { message: 'Mã OTP chỉ gồm chữ số.' }) otpCode?: string
}

export class SigningQueueItemDto {
    @IsIn(SIGNABLE_TYPES) type!: (typeof SIGNABLE_TYPES)[number]
    /** Tham số dựng chứng từ — mỗi loại tự kiểm tra (cùng DTO với nút In thường). */
    @IsObject() params!: Record<string, unknown>
}

export class EnqueueSigningDto {
    @IsArray() @ArrayMinSize(1) @ArrayMaxSize(300) @ValidateNested({ each: true }) @Type(() => SigningQueueItemDto)
    items!: SigningQueueItemDto[]
    /** Có thì ký luôn sau khi tạo (người có quyền ký + chứng thư). */
    @IsOptional() @ValidateNested() @Type(() => SignNowDto) signNow?: SignNowDto
}

/** "In (KS)" từ hộp in đơn theo khách: đơn đã chọn hoặc mọi đơn khớp điều kiện, mỗi đơn một chứng từ. */
export class EnqueueOrdersDto extends PrintCustomerOrdersDto {
    @IsOptional() @ValidateNested() @Type(() => SignNowDto) signNow?: SignNowDto
}

export class SigningIdsDto {
    @IsArray() @ArrayMinSize(1) @ArrayMaxSize(300) @IsUUID('all', { each: true }) ids!: string[]
}

export class SignSigningDto extends SigningIdsDto {
    @IsUUID() certificateId!: string
    @IsOptional() @IsString() @Matches(/^\d{4,10}$/, { message: 'Mã OTP chỉ gồm chữ số.' }) otpCode?: string
}

/** Bộ lọc màn Ký số (không gồm tab / trang) — dùng lại cho "tải ZIP theo bộ lọc". */
export class SigningFilterDto {
    @IsOptional() @IsIn([...SIGNABLE_TYPES, 'UPLOAD']) sourceType?: string
    @IsOptional() @IsUUID() customerPartyId?: string
    @IsOptional() @IsString() @MaxLength(80) keyword?: string
    /** Kỳ chứng từ (ngày đơn, cuối kỳ bảng kê…). */
    @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dateFrom?: string
    @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dateTo?: string
    /** Tình trạng khách ký. */
    @IsOptional() @IsIn(['none', 'signed', 'review']) buyer?: 'none' | 'signed' | 'review'
}

export class ListSigningQueryDto extends SigningFilterDto {
    @IsIn(['pending', 'signed', 'cancelled']) tab!: 'pending' | 'signed' | 'cancelled'
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) pageSize?: number
}

export class SigningSourceQueryDto {
    @IsIn(SIGNABLE_TYPES) type!: string
    @IsString() @MaxLength(200) key!: string
}

/** Nén ZIP: các bản đã chọn, hoặc tất cả bản đã ký khớp bộ lọc. */
export class SigningZipDto {
    @IsOptional() @IsArray() @ArrayMaxSize(500) @IsUUID('all', { each: true }) ids?: string[]
    @IsOptional() @ValidateNested() @Type(() => SigningFilterDto) filter?: SigningFilterDto
}
