import { Type } from 'class-transformer'
import { IsBoolean, IsEnum, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator'
import { VatRateKind } from '@prisma/client'

export class CreateVatRateDto {
    @IsString()
    name!: string

    /** Loại thuế ghi trên hóa đơn. Không gửi thì suy từ isExempt (cách gọi cũ). */
    @IsOptional()
    @IsEnum(VatRateKind)
    kind?: VatRateKind

    @Type(() => Number)
    @IsNumber()
    @Min(0)
    @Max(100)
    rate!: number

    /** Cách gọi cũ: true = KCT. Có kind thì bỏ qua. */
    @IsOptional()
    @IsBoolean()
    isExempt?: boolean

    @IsOptional()
    @IsBoolean()
    isActive?: boolean

    @IsOptional()
    @IsBoolean()
    isDefault?: boolean

    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    sortOrder?: number
}
