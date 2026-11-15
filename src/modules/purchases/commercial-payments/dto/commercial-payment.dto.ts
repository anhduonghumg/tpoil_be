import { Type } from 'class-transformer'
import { IsDateString, IsIn, IsNumber, IsOptional, IsString, IsUUID, Min } from 'class-validator'

export class CreateCommercialPaymentRequestDto {
    /** Bắt buộc với đơn mua lẻ (đề nghị theo hóa đơn). Đơn lô đề nghị theo đơn nên bỏ qua trường này. */
    @IsOptional()
    @IsUUID()
    supplierInvoiceId?: string

    /** Đơn lô: số tiền đề nghị đợt này; bỏ trống = toàn bộ phần còn chưa đề nghị của đơn. */
    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @Min(1)
    amountVnd?: number

    @IsOptional()
    @IsDateString()
    paymentDeadline?: string

    @IsOptional()
    @IsString()
    note?: string

    @IsOptional()
    @IsUUID()
    beneficiaryBankAccountId?: string

    @IsOptional()
    @IsString()
    beneficiaryAccountNo?: string
}

export class PaymentRequestDecisionDto {
    @IsOptional()
    @IsString()
    note?: string

    @IsOptional()
    @IsString()
    beneficiaryAccountNo?: string
}

export class RecordCommercialPaymentDto {
    /** Đợt trong kế hoạch thanh toán; bắt buộc khi đề nghị có kế hoạch. */
    @IsOptional()
    @IsUUID()
    planLineId?: string

    @IsOptional()
    @IsIn(['OWN_BANK', 'DIRECT_DISBURSEMENT'])
    fundingSource?: 'OWN_BANK' | 'DIRECT_DISBURSEMENT'

    @IsOptional()
    @IsUUID()
    sourceBankAccountId?: string

    @IsOptional()
    @IsString()
    lenderBankName?: string

    @IsOptional()
    @IsString()
    creditFacilityRef?: string

    @IsOptional()
    @IsString()
    disbursementNo?: string

    @Type(() => Number)
    @IsNumber()
    @Min(0.01)
    amountVnd!: number

    @IsDateString()
    paidAt!: string

    @IsOptional()
    @IsString()
    proofFileUrl?: string

    @IsOptional()
    @IsString()
    proofFileName?: string

    @IsOptional()
    @IsString()
    note?: string
}
