import { IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator'

export class CreateMerchantTypeDto {
    @IsString()
    @MinLength(1)
    @MaxLength(20)
    code!: string

    @IsString()
    @MinLength(1)
    @MaxLength(200)
    name!: string

    /** Được bán cho đối tác loại này (sinh vai trò khách hàng). */
    @IsBoolean()
    canSell!: boolean

    /** Được mua của đối tác loại này (sinh vai trò nhà cung cấp). */
    @IsBoolean()
    canBuy!: boolean

    @IsOptional()
    @IsBoolean()
    isActive?: boolean

    @IsOptional()
    @IsInt()
    @Min(0)
    sortOrder?: number

    @IsOptional()
    @IsString()
    @MaxLength(1000)
    note?: string | null
}

/** Mã loại không đổi sau khi tạo (đã dùng trong file Excel, bản in...). */
export class UpdateMerchantTypeDto {
    @IsOptional()
    @IsString()
    @MinLength(1)
    @MaxLength(200)
    name?: string

    @IsOptional()
    @IsBoolean()
    canSell?: boolean

    @IsOptional()
    @IsBoolean()
    canBuy?: boolean

    @IsOptional()
    @IsBoolean()
    isActive?: boolean

    @IsOptional()
    @IsInt()
    @Min(0)
    sortOrder?: number

    @IsOptional()
    @IsString()
    @MaxLength(1000)
    note?: string | null
}
