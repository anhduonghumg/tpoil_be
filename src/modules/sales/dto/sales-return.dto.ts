import { Type } from 'class-transformer'
import {
    ArrayMinSize,
    IsArray,
    IsDateString,
    IsEnum,
    IsInt,
    IsNumber,
    IsOptional,
    IsString,
    IsUUID,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator'
import { SalesReturnStatus } from '@prisma/client'

export class ListSalesReturnsQueryDto {
    @IsOptional()
    @IsEnum(SalesReturnStatus)
    status?: SalesReturnStatus

    @IsOptional()
    @IsUUID()
    warehouseId?: string

    @IsOptional()
    @IsUUID()
    salesOrderId?: string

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

export class ConfirmSalesReturnLineDto {
    @IsUUID()
    salesReturnLineId!: string

    /** Số thực nhận; 0 = dòng này khách không trả. */
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 6 })
    @Min(0)
    actualQty!: number

    @IsOptional()
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 6 })
    @Min(0)
    v15Qty?: number

    @IsOptional()
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 3 })
    temperatureC?: number
}

export class ConfirmSalesReturnDto {
    @IsArray()
    @ArrayMinSize(1)
    @ValidateNested({ each: true })
    @Type(() => ConfirmSalesReturnLineDto)
    lines!: ConfirmSalesReturnLineDto[]

    @IsOptional()
    @IsString()
    @MaxLength(100)
    receiptDocNo?: string

    @IsOptional()
    @IsDateString()
    receivedAt?: string

    @IsOptional()
    @IsString()
    @MaxLength(1000)
    note?: string
}

export class CancelSalesReturnDto {
    @IsString()
    @MaxLength(1000)
    reason!: string
}
