// dto/list-price-bulletins.dto.ts
import { IsOptional, IsString, IsIn, IsInt, Min, IsNumberString, IsEnum, Matches, IsArray, IsUUID } from 'class-validator'
import { Transform, Type } from 'class-transformer'
import { PriceBulletinStatus } from '@prisma/client'

export class ListPriceBulletinsDto {
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @IsOptional()
    page?: number

    @Type(() => Number)
    @IsInt()
    @Min(1)
    @IsOptional()
    pageSize?: number

    @IsOptional()
    @IsString()
    keyword?: string

    @IsOptional()
    @IsIn(['DRAFT', 'PUBLISHED', 'VOID'])
    status?: 'DRAFT' | 'PUBLISHED' | 'VOID'

    /** Ngày áp dụng từ / đến (YYYY-MM-DD, theo ngày Việt Nam), tính cả hai đầu. */
    @IsOptional()
    @Matches(/^\d{4}-\d{2}-\d{2}$/)
    dateFrom?: string

    @IsOptional()
    @Matches(/^\d{4}-\d{2}-\d{2}$/)
    dateTo?: string

    /** Chỉ bảng giá có các mặt hàng này; mỗi bảng giá cũng chỉ trả về dòng của các mặt hàng đó. */
    @IsOptional()
    @Transform(({ value }) => (Array.isArray(value) ? value : typeof value === 'string' && value ? value.split(',') : undefined))
    @IsArray()
    @IsUUID('all', { each: true })
    productIds?: string[]

    /** Trạng thái gửi Bộ Công Thương, khớp nhãn cột "Gửi Bộ": SENT / FAILED (lần bấm gần nhất lỗi) / NOT_SENT. */
    @IsOptional()
    @IsIn(['SENT', 'FAILED', 'NOT_SENT'])
    moitStatus?: 'SENT' | 'FAILED' | 'NOT_SENT'
}

export class ListPriceItemsDto {
    @IsOptional()
    @IsString()
    keyword?: string

    @IsOptional()
    @IsEnum(PriceBulletinStatus)
    status?: PriceBulletinStatus

    @IsOptional()
    @IsString()
    productId?: string

    @IsOptional()
    @IsString()
    regionId?: string

    @IsOptional()
    @IsString()
    onDate?: string

    @IsOptional()
    @IsNumberString()
    page?: string

    @IsOptional()
    @IsNumberString()
    pageSize?: string
}
