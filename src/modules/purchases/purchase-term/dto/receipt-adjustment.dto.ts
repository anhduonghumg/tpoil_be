import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator'

export class ReviewReceiptAdjustmentDto {
    @IsIn(['APPROVE', 'REJECT'])
    decision!: 'APPROVE' | 'REJECT'

    @IsOptional()
    @IsString()
    @MaxLength(1000)
    note?: string
}

export class ResubmitReceiptAdjustmentDto {
    @IsString()
    @MaxLength(1000)
    reason!: string
}
