import { Type } from 'class-transformer'
import { IsDateString, IsEnum, IsInt, IsOptional, IsString, Min } from 'class-validator'
import { PartyType } from '@prisma/client'

export enum CustomerSelectRole {
    CUSTOMER = 'CUSTOMER',
    SUPPLIER = 'SUPPLIER',
    INTERNAL = 'INTERNAL',
    SHIP_OWNER = 'SHIP_OWNER',
    SEA_CARRIER = 'SEA_CARRIER',
    INSURER = 'INSURER',
    SURVEYOR = 'SURVEYOR',
    SHIPPING_AGENT = 'SHIPPING_AGENT',

    /**
     * Lọc theo chiều giao dịch xăng dầu — chỉ hiện đúng đối tác đặt được chứng từ, thay
     * vì để người dùng chọn rồi mới báo lỗi ở bước gửi duyệt.
     * SELLABLE = loại thương nhân được bán cho (danh mục: canSell), PURCHASABLE = được mua của (canBuy).
     */
    SELLABLE = 'SELLABLE',
    PURCHASABLE = 'PURCHASABLE',

    /** Đối tác kinh doanh dùng chung cho cấu hình vận hành (khách hàng hoặc nhà cung cấp). */
    PARTNER = 'PARTNER',
}

export class CustomerSelectQueryDto {
    @IsOptional()
    @IsString()
    keyword?: string

    @IsOptional()
    @IsEnum(PartyType)
    partyType?: PartyType

    @IsOptional()
    @IsEnum(CustomerSelectRole)
    role?: CustomerSelectRole

    /** Ngày chính xác cần xét hiệu lực loại thương nhân. */
    @IsOptional()
    @IsDateString()
    effectiveAt?: string

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page?: number = 1

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageSize?: number = 50
}
