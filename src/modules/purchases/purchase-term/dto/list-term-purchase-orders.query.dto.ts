import { IsEnum, IsOptional, IsString, IsUUID, IsIn } from 'class-validator'
import { PaymentMode, PurchaseOrderStatus, PurchaseOrderType, TermPaymentRequestStatus } from '@prisma/client'

export class ListTermPurchaseOrdersQueryDto {
    @IsOptional()
    @IsString()
    keyword?: string

    @IsOptional()
    @IsEnum(PurchaseOrderStatus)
    status?: PurchaseOrderStatus

    @IsOptional()
    @IsEnum(PurchaseOrderType)
    orderType?: PurchaseOrderType

    @IsOptional()
    @IsEnum(PaymentMode)
    paymentMode?: PaymentMode

    @IsOptional()
    @IsEnum(TermPaymentRequestStatus)
    paymentStatus?: TermPaymentRequestStatus

    @IsOptional()
    @IsUUID()
    supplierCustomerId?: string

    @IsOptional()
    @IsString()
    fromDate?: string

    @IsOptional()
    @IsString()
    toDate?: string

    /** Tab danh sách: OPEN = đang chạy (chưa hoàn tất, chưa hủy). */
    @IsOptional()
    @IsIn(['OPEN', 'COMPLETED', 'CANCELLED', 'ALL'])
    scope?: 'OPEN' | 'COMPLETED' | 'CANCELLED' | 'ALL'

    @IsOptional()
    @IsString()
    page?: string

    @IsOptional()
    @IsString()
    pageSize?: string
}
