import { Type } from 'class-transformer'
import {
    ArrayMaxSize,
    IsArray,
    IsBoolean,
    IsNumber,
    IsOptional,
    IsString,
    IsUUID,
    Matches,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator'

export class HoldReallocationPlanItemDto {
    /** Dòng đơn đang giữ hàng (đã duyệt, chưa xuất kho) mà người duyệt chọn lấy. */
    @IsUUID()
    donorSalesOrderLineId: string

    @Type(() => Number)
    @IsNumber()
    @Min(0.000001)
    qty: number
}

/** Thay toàn bộ lựa chọn nguồn hàng đang giữ của một dòng đơn chờ duyệt; mảng rỗng = bỏ chọn. */
export class SetHoldReallocationPlansDto {
    @IsArray()
    @ArrayMaxSize(20)
    @ValidateNested({ each: true })
    @Type(() => HoldReallocationPlanItemDto)
    plans: HoldReallocationPlanItemDto[]

    /** Ghi chú của người cho phép bán vượt (ví dụ: lý do, đã báo khách). */
    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string
}

export class HoldReallocationSummaryQueryDto {
    /** Tháng theo giờ Việt Nam, dạng YYYY-MM. */
    @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
    month: string
}

export class ListHoldReallocationsQueryDto {
    /** Bỏ trống = đang chờ bù; ALL = mọi phiếu đã thực hiện; hoặc một trạng thái cụ thể. */
    @IsOptional()
    @IsString()
    status?: string

    /** Chỉ lấy phiếu mà đơn này là đơn bị lấy hoặc đơn nhận. */
    @IsOptional()
    @IsUUID()
    salesOrderId?: string
}

export class HoldDonorQueryDto {
    @IsUUID()
    salesOrderLineId: string
}

export class RequestOversellDto {
    /** Lý do Sale xin bán vượt (khách cần gấp, đã hẹn ngày giao…). */
    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string
}

export class DecideOversellDto {
    @IsBoolean()
    approve: boolean

    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string
}
