import { IsDateString, IsOptional, IsString, MaxLength } from 'class-validator'

export class SetMerchantRoleDto {
    /**
     * Mã loại thương nhân trong danh mục (VD TNPP). Bỏ trống = đối tác không phải thương nhân xăng dầu
     * (đơn vị dịch vụ, nội bộ...); khi đó CUSTOMER/SUPPLIER sinh ra từ loại cũ sẽ được đóng kỳ.
     */
    @IsOptional()
    @IsString()
    @MaxLength(20)
    merchantRole?: string | null

    /** Áp dụng từ ngày nào; bỏ trống thì tính từ hôm nay. */
    @IsOptional()
    @IsDateString()
    effectiveFrom?: string
}
