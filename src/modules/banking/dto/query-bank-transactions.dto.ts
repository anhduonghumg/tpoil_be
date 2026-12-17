import { Type } from 'class-transformer'
import { IsDateString, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator'
import { PaginationQueryDto } from 'src/common/dto/pagination-query.dto'

export class QueryBankTransactionsDto extends PaginationQueryDto {
    @IsOptional()
    @IsUUID()
    bankAccountId?: string

    @IsOptional()
    @IsString()
    @MaxLength(500)
    bankAccountSearch?: string

    @IsOptional()
    @IsDateString()
    fromDate?: string

    @IsOptional()
    @IsDateString()
    toDate?: string

    @IsOptional()
    @IsString()
    keyword?: string

    @IsOptional()
    @IsIn(['UNMATCHED', 'AUTO_MATCHED', 'MANUAL_MATCHED', 'PARTIAL_MATCHED', 'IGNORED'])
    matchStatus?: 'UNMATCHED' | 'AUTO_MATCHED' | 'MANUAL_MATCHED' | 'PARTIAL_MATCHED' | 'IGNORED'

    @IsOptional()
    @IsIn(['PENDING', 'SUGGESTED', 'PARTIALLY_ALLOCATED', 'ALLOCATED', 'IGNORED'])
    reconciliationStatus?: 'PENDING' | 'SUGGESTED' | 'PARTIALLY_ALLOCATED' | 'ALLOCATED' | 'IGNORED'

    /** Gộp cho màn tra cứu: OPEN = chưa khớp xong, MATCHED = đã khớp đủ, IGNORED = đã bỏ qua. */
    @IsOptional()
    @IsIn(['OPEN', 'MATCHED', 'IGNORED'])
    state?: 'OPEN' | 'MATCHED' | 'IGNORED'

    @IsOptional()
    @IsIn(['IN', 'OUT'])
    direction?: 'IN' | 'OUT'

    @IsOptional()
    @Type(() => String)
    confirmed?: string
}
