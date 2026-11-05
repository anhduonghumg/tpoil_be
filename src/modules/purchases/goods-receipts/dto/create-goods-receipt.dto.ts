import { IsDateString, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Min } from 'class-validator'
import { Type } from 'class-transformer'

export class CreateGoodsReceiptAutoConfirmDto {
    @IsUUID()
    purchaseOrderId: string

    @IsUUID()
    purchaseOrderLineId: string

    @IsString()
    receiptNo: string

    @IsDateString()
    receiptDate: string

    @IsNumber()
    @Min(0.0000001)
    qty: number

    @IsOptional()
    @IsUUID()
    supplierLocationId?: string

    @IsOptional()
    @IsUUID()
    vehicleId?: string

    @IsOptional()
    @IsUUID()
    driverId?: string

    @IsOptional()
    @IsNumber()
    @Min(0)
    shippingFee?: number

    @IsOptional()
    @IsNumber()
    tempC?: number

    @IsOptional()
    @IsNumber()
    density?: number

    @IsOptional()
    @IsNumber()
    standardQtyV15?: number
}

export class ListGoodsReceiptsQueryDto {
    @IsOptional()
    @IsString()
    purchaseOrderId?: string

    @IsOptional()
    @IsString()
    supplierCustomerId?: string

    @IsOptional()
    @IsUUID()
    warehouseId?: string

    @IsOptional()
    @IsUUID()
    productId?: string

    @IsOptional()
    @IsString()
    status?: string

    @IsOptional()
    @IsString()
    keyword?: string

    @IsOptional()
    @IsDateString()
    dateFrom?: string

    @IsOptional()
    @IsDateString()
    dateTo?: string

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    page?: number

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    limit?: number
}

export class GoodsReceiptStockCardQueryDto {
    @IsUUID()
    warehouseId: string

    @IsUUID()
    productId: string

    @IsOptional()
    @IsUUID()
    ownerPartyId?: string

    @IsOptional()
    @IsDateString()
    dateFrom?: string

    @IsOptional()
    @IsDateString()
    dateTo?: string
}

/** Kho duyệt nhập: hàng TERM vào tồn ở trạng thái nào. */
export const GOODS_RECEIPT_ISSUE_MODES = ['SELL_AND_ISSUE', 'SELL_ONLY'] as const
export type GoodsReceiptIssueMode = (typeof GOODS_RECEIPT_ISSUE_MODES)[number]

export class ConfirmGoodsReceiptDto {
    /** SELL_AND_ISSUE: được bán + được xuất. SELL_ONLY: được bán, chưa được xuất (chờ mở xuất). */
    @IsOptional()
    @IsIn(GOODS_RECEIPT_ISSUE_MODES)
    issueMode?: GoodsReceiptIssueMode
}
