import { IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator'

export class ConsignmentStatementListQueryDto {
    /** Kỳ bảng kê, dạng YYYY-MM. */
    @Matches(/^\d{4}-\d{2}$/)
    month!: string
}

export class ConsignmentStatementBatchQueryDto {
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
}

export class ConsignmentStatementQueryDto {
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
}
