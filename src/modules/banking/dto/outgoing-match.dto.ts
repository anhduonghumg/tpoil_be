import { Type } from 'class-transformer'
import { ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsInt, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator'

export class OutgoingQueueQueryDto {
    @IsOptional()
    @IsUUID()
    bankAccountId?: string

    @IsOptional()
    @IsString()
    @MaxLength(100)
    keyword?: string

    @IsOptional()
    @IsUUID()
    importId?: string

    @IsOptional()
    @IsDateString()
    fromDate?: string

    @IsOptional()
    @IsDateString()
    toDate?: string
}

export class OutgoingDoneQueryDto extends OutgoingQueueQueryDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page?: number

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(100)
    pageSize?: number
}

export class OutgoingTargetsQueryDto {
    @IsOptional()
    @IsString()
    @MaxLength(100)
    keyword?: string
}

export class OutgoingForTargetQueryDto {
    /** Khóa hồ sơ chi, cách nhau bởi dấu phẩy (vd. CP:<id>,TI:<id>). */
    @IsString()
    @MaxLength(2000)
    keys!: string
}

export class OutgoingMatchTargetDto {
    @IsString()
    @Matches(/^(CP|CL|TI|TR|GP|GR):[0-9a-f-]{36}(:([0-9a-f-]{36}|-))?$/)
    key!: string

    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @Min(0.01)
    amountVnd?: number
}

export class OutgoingMatchDto {
    @IsArray()
    @ArrayMaxSize(50)
    @ValidateNested({ each: true })
    @Type(() => OutgoingMatchTargetDto)
    targets!: OutgoingMatchTargetDto[]

    /** Phần của dòng sao kê là phí ngân hàng trừ chung vào lệnh (tối đa 200.000 đ). */
    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @Min(0)
    feeVnd?: number

    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string
}

export class OutgoingAutoMatchDto {
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(500)
    @IsUUID('all', { each: true })
    transactionIds!: string[]
}

export class OutgoingUnmatchDto {
    @IsString()
    @MinLength(3)
    @MaxLength(500)
    reason!: string
}
