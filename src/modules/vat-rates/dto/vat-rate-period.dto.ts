import { IsDateString, IsOptional, IsString, IsUUID } from 'class-validator'

export class CreateVatRatePeriodDto {
    @IsUUID()
    vatRateId!: string

    @IsDateString()
    effectiveFrom!: string

    /** Để trống là đang áp dụng tới nay. */
    @IsOptional()
    @IsDateString()
    effectiveTo?: string | null

    @IsOptional()
    @IsString()
    note?: string | null
}

export class UpdateVatRatePeriodDto {
    @IsOptional()
    @IsUUID()
    vatRateId?: string

    @IsOptional()
    @IsDateString()
    effectiveFrom?: string

    @IsOptional()
    @IsDateString()
    effectiveTo?: string | null

    @IsOptional()
    @IsString()
    note?: string | null
}
