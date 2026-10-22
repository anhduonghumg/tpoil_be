import { PaymentPlanMethod } from '@prisma/client'
import { Type } from 'class-transformer'
import {
    ArrayMinSize,
    IsArray,
    IsDateString,
    IsEnum,
    IsNumber,
    IsOptional,
    IsString,
    IsUUID,
    MaxLength,
    Min,
    MinLength,
    ValidateNested,
} from 'class-validator'

export class PaymentPlanLineDto {
    /** Có id = sửa đợt đang có; không có = đợt mới. */
    @IsOptional()
    @IsUUID()
    id?: string

    @IsDateString()
    plannedDate!: string

    @Type(() => Number)
    @IsNumber()
    @Min(0.01)
    amountVnd!: number

    @IsEnum(PaymentPlanMethod)
    method!: PaymentPlanMethod

    /** Tài khoản công ty chuyển tiền đi. */
    @IsUUID()
    bankAccountId!: string

    /** Tài khoản người nhận, thuộc nhà cung cấp của đơn. */
    @IsUUID()
    beneficiaryBankAccountId!: string

    @IsOptional()
    @IsString()
    @MaxLength(200)
    lenderBankName?: string

    @IsOptional()
    @IsString()
    @MaxLength(200)
    creditFacilityRef?: string

    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string
}

export class SavePaymentPlanDto {
    @IsArray()
    @ArrayMinSize(1)
    @ValidateNested({ each: true })
    @Type(() => PaymentPlanLineDto)
    lines!: PaymentPlanLineDto[]

    @IsOptional()
    @IsString()
    @MaxLength(1000)
    note?: string
}

export class PaymentPlanNoteDto {
    @IsOptional()
    @IsString()
    @MaxLength(1000)
    note?: string
}

export class PaymentPlanResubmitDto {
    @IsOptional()
    @IsString()
    @MaxLength(1000)
    note?: string

    /** Số tiền đề nghị mới; chỉ áp dụng cho đề nghị đơn TE (đề nghị TM theo số còn nợ của hóa đơn). */
    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @Min(0.01)
    amountVnd?: number
}

export class PaymentPlanReasonDto {
    @IsString()
    @MinLength(3)
    @MaxLength(1000)
    reason!: string
}

export class LinkDisbursementTransactionDto {
    @IsUUID()
    bankTransactionId!: string
}
