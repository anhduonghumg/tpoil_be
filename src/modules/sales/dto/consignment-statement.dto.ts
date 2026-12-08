import { IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator'
import { REPRINT_REASON_KEYS, type ReprintReason } from '../document-check/document-check.reasons'

export class ConsignmentStatementListQueryDto {
    /** Kỳ bảng kê, dạng YYYY-MM. */
    @Matches(/^\d{4}-\d{2}$/)
    month!: string
}

/** In lại bảng kê đã in / đã gửi khách: lý do (xem Theo dõi chứng từ). */
class ReprintFields {
    @IsOptional()
    @IsIn(REPRINT_REASON_KEYS)
    reason?: ReprintReason

    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string
}

export class ConsignmentStatementBatchQueryDto extends ReprintFields {
    @Matches(/^\d{4}-\d{2}$/)
    month!: string

    /** Danh sách khách, cách nhau bằng dấu phẩy. */
    @IsString()
    customerPartyIds!: string

    @IsOptional()
    @IsString()
    @MaxLength(120)
    repAName?: string

    @IsOptional()
    @IsString()
    @MaxLength(120)
    repATitle?: string

    /** Mẫu in (id mẫu, "SYSTEM" = mẫu hệ thống); trống = mẫu đang dùng của từng khách. */
    @IsOptional()
    @IsString()
    templateId?: string
}

export class ConsignmentStatementQueryDto extends ReprintFields {
    @IsUUID()
    customerPartyId!: string

    /** Kỳ bảng kê, dạng YYYY-MM. */
    @Matches(/^\d{4}-\d{2}$/)
    month!: string

    /** Đại diện bên A (công ty mình) và bên B (khách) in trên bảng kê; để trống thì in dòng chấm. */
    @IsOptional()
    @IsString()
    @MaxLength(120)
    repAName?: string

    @IsOptional()
    @IsString()
    @MaxLength(120)
    repATitle?: string

    @IsOptional()
    @IsString()
    @MaxLength(120)
    repBName?: string

    @IsOptional()
    @IsString()
    @MaxLength(120)
    repBTitle?: string

    /** Mẫu in (id mẫu, "SYSTEM" = mẫu hệ thống); trống = mẫu đang dùng của khách. */
    @IsOptional()
    @IsString()
    templateId?: string
}
