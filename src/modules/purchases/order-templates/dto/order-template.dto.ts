import { Type } from 'class-transformer'
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator'
import { ORDER_TEMPLATE_COLUMNS, type OrderTemplateColumnKey } from '../order-template.definitions'

export class OrderTemplateColumnDto {
    @IsIn(Object.keys(ORDER_TEMPLATE_COLUMNS)) key!: OrderTemplateColumnKey
    @IsString() @MaxLength(120) label!: string
}

export class UpsertPurchaseOrderTemplateDto {
    @IsOptional() @IsUUID() supplierPartyId?: string | null
    @IsString() @MaxLength(200) name!: string
    @IsOptional() @IsIn(['TERM', 'COMMERCIAL', 'ALL']) scope?: 'TERM' | 'COMMERCIAL' | 'ALL'
    @IsOptional() @IsBoolean() isDefault?: boolean
    @IsOptional() @IsBoolean() active?: boolean
    @IsString() @MaxLength(200) title!: string
    @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) bases!: string[]
    @IsOptional() @IsString() intro?: string | null
    @IsArray() @ArrayMaxSize(12) @ValidateNested({ each: true }) @Type(() => OrderTemplateColumnDto) columns!: OrderTemplateColumnDto[]
    @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) clauses!: string[]
    @IsString() @MaxLength(300) signLeft!: string
    @IsOptional() @IsString() @MaxLength(300) signRight?: string
    @IsOptional() @IsString() note?: string | null
}

export class ListPurchaseOrderTemplatesQueryDto {
    @IsOptional() @IsUUID() supplierPartyId?: string
    @IsOptional() @IsIn(['TERM', 'COMMERCIAL', 'ALL']) scope?: 'TERM' | 'COMMERCIAL' | 'ALL'
    @IsOptional() @IsString() keyword?: string
    /** Chỉ mẫu chưa gắn NCC (nhập từ Excel chưa khớp được tên). */
    @IsOptional() @IsString() unassigned?: string
}

/** Câu chữ người lập sửa riêng cho một đơn (không đổi mẫu gốc). */
export class OrderTemplateOverridesDto {
    @IsOptional() @IsString() @MaxLength(200) title?: string
    @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) bases?: string[]
    @IsOptional() @IsString() intro?: string | null
    @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) clauses?: string[]
    @IsOptional() @IsString() @MaxLength(300) signLeft?: string
    @IsOptional() @IsString() @MaxLength(300) signRight?: string
}

/** In đơn đặt hàng theo mẫu: id mẫu ("SYSTEM" = mẫu hệ thống), laycan, câu chữ sửa riêng. */
export class OrderTemplatePrintDto {
    @IsOptional() @IsString() templateId?: string
    @IsOptional() @IsString() laycan?: string
    @IsOptional() @ValidateNested() @Type(() => OrderTemplateOverridesDto) content?: OrderTemplateOverridesDto
}
