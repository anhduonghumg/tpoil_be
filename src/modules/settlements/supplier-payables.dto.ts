import { Type } from 'class-transformer'
import { IsDateString, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator'

export class SupplierPayablesQueryDto {
    @IsDateString({ strict: true })
    @Matches(/^\d{4}-\d{2}-\d{2}$/)
    dateFrom!: string

    @IsDateString({ strict: true })
    @Matches(/^\d{4}-\d{2}-\d{2}$/)
    dateTo!: string

    @IsOptional()
    @IsUUID()
    supplierPartyId?: string

    @IsOptional()
    @IsUUID()
    legalEntityId?: string

    @IsOptional()
    @IsString()
    @MaxLength(150)
    keyword?: string

    @IsOptional()
    @Matches(/^[A-Z]{3}$/)
    currency?: string = 'VND'

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page?: number = 1

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(200)
    pageSize?: number = 30
}
