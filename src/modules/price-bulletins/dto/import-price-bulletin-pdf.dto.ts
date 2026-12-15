import { IsArray, IsNotEmpty, IsString, ValidateNested, IsNumber, IsBoolean, IsISO8601 } from 'class-validator'
import { Type } from 'class-transformer'

export class CommitImportLineDto {
    @IsString() @IsNotEmpty() productId!: string
    @IsString() @IsNotEmpty() regionId!: string
    @IsNumber() @IsNotEmpty() price!: number
}

export class CommitImportDto {
    @IsISO8601() @IsNotEmpty() effectiveFrom!: string

    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => CommitImportLineDto)
    lines!: CommitImportLineDto[]

    @IsBoolean()
    isOverride!: boolean
}
