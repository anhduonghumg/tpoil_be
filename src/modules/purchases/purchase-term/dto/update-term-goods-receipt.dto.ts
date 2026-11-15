import { PartialType } from '@nestjs/mapped-types'
import { CreateTermGoodsReceiptDto } from './create-term-goods-receipt.dto'
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator'

export class UpdateTermGoodsReceiptDto extends PartialType(CreateTermGoodsReceiptDto) {
    @IsOptional()
    @IsBoolean()
    relatedUpdatesConfirmed?: boolean

    @IsOptional()
    @IsString()
    @MaxLength(1000)
    adjustmentReason?: string
}
