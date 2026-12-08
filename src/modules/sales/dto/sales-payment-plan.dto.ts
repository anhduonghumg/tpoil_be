import { Type } from 'class-transformer'
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min } from 'class-validator'

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

export const PAYMENT_PLAN_STATUSES = ['OVERDUE', 'DUE_SOON', 'UPCOMING', 'PAID'] as const
export type PaymentPlanRowStatus = (typeof PAYMENT_PLAN_STATUSES)[number]

export class ListSalesPaymentPlansQueryDto {
    @IsOptional()
    @IsIn(PAYMENT_PLAN_STATUSES)
    status?: PaymentPlanRowStatus

    /** Số đơn, mã hoặc tên khách. */
    @IsOptional()
    @IsString()
    @MaxLength(100)
    keyword?: string

    @IsOptional()
    @IsUUID()
    customerPartyId?: string

    /** Kế toán phụ trách khách hàng (Party.accountingOwnerEmpId). */
    @IsOptional()
    @IsUUID()
    accountingOwnerEmpId?: string

    @IsOptional()
    @Matches(DATE_ONLY)
    dueFrom?: string

    @IsOptional()
    @Matches(DATE_ONLY)
    dueTo?: string

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page?: number

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    limit?: number
}
