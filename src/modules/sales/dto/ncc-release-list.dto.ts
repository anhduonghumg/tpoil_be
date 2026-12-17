import { Transform } from 'class-transformer'
import { IsBoolean, IsOptional, IsUUID, Matches } from 'class-validator'

export class NccReleaseListQueryDto {
    /** Ngày xuất, dạng YYYY-MM-DD. */
    @Matches(/^\d{4}-\d{2}-\d{2}$/)
    date!: string

    @IsOptional()
    @IsUUID()
    warehouseId?: string

    /** Gồm cả đơn / lệnh rút còn nháp. */
    @IsOptional()
    @Transform(({ value }) => value === true || value === 'true' || value === '1')
    @IsBoolean()
    includeDraft?: boolean
}
