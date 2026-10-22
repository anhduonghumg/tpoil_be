import { FuelProductGroup } from '@prisma/client'
import { Type } from 'class-transformer'
import { IsArray, IsEnum, IsNumber, IsOptional, IsUUID, Max, Min, ValidateNested } from 'class-validator'

export class WarehouseLossRateItemDto {
    @IsUUID()
    warehouseId!: string

    @IsEnum(FuelProductGroup)
    productGroup!: FuelProductGroup

    /** % hao hụt khi rút; bỏ trống (null) để xóa tỷ lệ của kho/nhóm hàng này. */
    @IsOptional()
    @IsNumber()
    @Min(0)
    @Max(100)
    withdrawLossRatePercent?: number | null
}

export class SaveWarehouseLossRatesDto {
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => WarehouseLossRateItemDto)
    items!: WarehouseLossRateItemDto[]
}
