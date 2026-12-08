import { IsDateString, IsObject, IsOptional, IsString, MaxLength } from 'class-validator'

/** Lập / sửa đề nghị thanh toán phí bảo hiểm từ một dòng bảo hiểm. */
export class SaveInsurancePaymentRequestDto {
    @IsDateString()
    requestDate!: string

    @IsOptional()
    @IsDateString()
    paymentDeadline?: string

    @IsString()
    @MaxLength(200)
    requesterName!: string

    @IsOptional()
    @IsString()
    @MaxLength(200)
    requesterDepartment?: string

    @IsString()
    @MaxLength(300)
    beneficiaryName!: string

    @IsOptional()
    @IsString()
    beneficiaryAccountNo?: string

    @IsOptional()
    @IsString()
    beneficiaryAccountName?: string

    @IsOptional()
    @IsString()
    beneficiaryBankName?: string

    @IsOptional()
    @IsString()
    invoiceNo?: string

    @IsOptional()
    @IsString()
    note?: string

    /** Câu chữ + các dòng của phiếu in (PaymentPrintContent). Tổng tiền đề nghị = tổng các dòng. */
    @IsObject()
    printContent!: Record<string, unknown>
}

export class CancelInsurancePaymentRequestDto {
    @IsString()
    @MaxLength(500)
    reason!: string
}

export class SavePaymentPrintTemplateDto {
    @IsObject()
    content!: Record<string, unknown>
}

