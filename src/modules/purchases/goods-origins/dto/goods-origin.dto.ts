import { Type } from 'class-transformer'
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator'

export class UpsertGoodsOriginDto {
    @IsString()
    @IsNotEmpty()
    @MaxLength(50)
    code!: string

    @IsString()
    @IsNotEmpty()
    @MaxLength(255)
    name!: string
}

export class ListGoodsOriginsQueryDto {
    @IsOptional()
    @IsString()
    search?: string

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page?: number

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(500)
    pageSize?: number
}
