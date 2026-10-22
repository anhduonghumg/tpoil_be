import { Type } from 'class-transformer'
import {
    ArrayMinSize,
    IsArray,
    IsNumber,
    IsOptional,
    IsString,
    IsUUID,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator'

export class CreateSalesOrderAdjustmentLineDto {
    @IsUUID()
    salesOrderLineId!: string

    @IsOptional()
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 6 })
    @Min(0.000001)
    adjustedQty?: number

    @IsOptional()
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 8 })
    @Min(0)
    adjustedUnitPrice?: number
}

export class CreateSalesOrderAdjustmentDto {
    @IsUUID()
    salesOrderId!: string

    @IsString()
    reason!: string

    @IsArray()
    @ArrayMinSize(1)
    @ValidateNested({ each: true })
    @Type(() => CreateSalesOrderAdjustmentLineDto)
    lines!: CreateSalesOrderAdjustmentLineDto[]

    /** Xe / lái xe cho lần xuất bổ sung (khi tăng lượng sau xuất); trống = theo lệnh xuất gốc. */
    @IsOptional()
    @IsString()
    @MaxLength(30)
    supplementaryVehiclePlate?: string

    @IsOptional()
    @IsString()
    @MaxLength(200)
    supplementaryDriverName?: string
}

export class DecideSalesOrderAdjustmentDto {
    @IsOptional()
    @IsString()
    note?: string
}
