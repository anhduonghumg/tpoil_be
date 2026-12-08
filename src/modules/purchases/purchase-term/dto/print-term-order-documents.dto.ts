import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator'
import { Type } from 'class-transformer'

/** Câu chữ người lập sửa riêng cho đơn này (không đổi mẫu gốc của NCC). */
export class TermOrderContentOverrideDto {
    @IsOptional() @IsString() @MaxLength(200) title?: string
    @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) bases?: string[]
    @IsOptional() @IsString() intro?: string | null
    @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) clauses?: string[]
    @IsOptional() @IsString() @MaxLength(300) signLeft?: string
    @IsOptional() @IsString() @MaxLength(300) signRight?: string
}

export class GenerateTermOrderDocumentDto {
    /** Mẫu đơn của NCC (id) hoặc "SYSTEM" = mẫu viết sẵn trong hệ thống. Trống = mẫu mặc định của NCC. */
    @IsOptional()
    @IsString()
    templateId?: string

    /** Laycan in vào điều khoản có {laycan}. */
    @IsOptional()
    @IsString()
    laycan?: string

    @IsOptional()
    @ValidateNested()
    @Type(() => TermOrderContentOverrideDto)
    content?: TermOrderContentOverrideDto

    @IsOptional()
    @IsIn(['FACTORY', 'WAREHOUSE'])
    deliveryMode?: 'FACTORY' | 'WAREHOUSE'

    @IsOptional()
    @IsIn(['BINH_SON', 'NGHI_SON', 'IMPORT'])
    originSource?: 'BINH_SON' | 'NGHI_SON' | 'IMPORT'

    @IsOptional()
    @IsString()
    paymentMethodText?: string
}

export class PrintTermOrderDocumentsDto {
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(100)
    @IsUUID('all', { each: true })
    ids!: string[]

    @IsOptional()
    @IsBoolean()
    autoGenerate?: boolean

    @IsOptional()
    @ValidateNested()
    @Type(() => GenerateTermOrderDocumentDto)
    documentOptions?: GenerateTermOrderDocumentDto
}
