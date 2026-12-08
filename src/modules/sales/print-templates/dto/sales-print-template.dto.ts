import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator'
import {
    REPRESENTATIVE_SOURCES,
    SALES_PRINT_KINDS,
    SIGN_SIDES,
    type RepresentativeSource,
    type SalesPrintKind,
    type SignSide,
} from '../sales-print-template.definitions'

/** Câu chữ của một mẫu (dùng cho lưu mẫu và xem trước khi đang sửa). */
export class SalesPrintContentDto {
    @IsString() @MaxLength(300) title!: string
    @IsOptional() @IsString() @MaxLength(300) subtitle?: string | null
    @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) bases!: string[]
    @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) intro!: string[]
    @IsArray() @ArrayMaxSize(40) @IsString({ each: true }) clauses!: string[]
    @IsString() @MaxLength(300) signLeft!: string
    @IsString() @MaxLength(300) signRight!: string
    /** Cột chữ ký số của công ty; cột còn lại là ô ký trống cho khách. */
    @IsOptional() @IsIn(SIGN_SIDES) companySignSide?: SignSide
    @IsOptional() @IsIn(REPRESENTATIVE_SOURCES) representativeSource?: RepresentativeSource
}

export class UpsertSalesPrintTemplateDto extends SalesPrintContentDto {
    @IsIn(SALES_PRINT_KINDS) kind!: SalesPrintKind
    @IsOptional() @IsUUID() customerPartyId?: string | null
    @IsString() @MaxLength(200) name!: string
    @IsOptional() @IsBoolean() isDefault?: boolean
    @IsOptional() @IsBoolean() active?: boolean
    @IsOptional() @IsString() @MaxLength(1000) note?: string | null
}

export class PreviewSalesPrintTemplateDto extends SalesPrintContentDto {
    @IsIn(SALES_PRINT_KINDS) kind!: SalesPrintKind
}

export class ListSalesPrintTemplatesQueryDto {
    @IsOptional() @IsIn(SALES_PRINT_KINDS) kind?: SalesPrintKind
    @IsOptional() @IsUUID() customerPartyId?: string
    @IsOptional() @IsString() keyword?: string
}

export class SalesPrintTemplateOptionsQueryDto {
    @IsIn(SALES_PRINT_KINDS) kind!: SalesPrintKind
    @IsOptional() @IsUUID() customerPartyId?: string
}
