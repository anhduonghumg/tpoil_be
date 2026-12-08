import { SigningEnvironment } from '@prisma/client'
import {
    ArrayMaxSize,
    IsArray,
    IsBoolean,
    IsEnum,
    IsInt,
    IsNotEmpty,
    IsOptional,
    IsString,
    IsUUID,
    Matches,
    MaxLength,
    Min,
} from 'class-validator'

export class SigningEnvironmentDto {
    @IsEnum(SigningEnvironment)
    environment!: SigningEnvironment
}

/** Tài khoản / mật khẩu để trống = giữ nguyên giá trị đang lưu (màn chỉ nhận cờ "đã có"). */
export class UpdateSigningConnectionDto extends SigningEnvironmentDto {
    @IsString()
    @IsNotEmpty()
    @MaxLength(255)
    @Matches(/^https?:\/\/\S+$/, { message: 'Địa chỉ API phải bắt đầu bằng http:// hoặc https://' })
    baseUrl!: string

    @IsOptional()
    @IsString()
    @MaxLength(128)
    username?: string

    @IsOptional()
    @IsString()
    @MaxLength(255)
    password?: string
}

export class CreateSigningCertificateDto extends SigningEnvironmentDto {
    @IsString()
    @IsNotEmpty()
    @MaxLength(120)
    label!: string

    @IsString()
    @Matches(/^[0-9a-fA-F]{8,64}$/, { message: 'Serial chứng thư là chuỗi hex (8–64 ký tự).' })
    serial!: string

    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    pin!: string

    @IsOptional()
    @IsInt()
    @Min(1)
    templateId?: number | null

    @IsArray()
    @ArrayMaxSize(200)
    @IsUUID('all', { each: true })
    userIds!: string[]
}

/** PIN để trống = giữ PIN cũ; nhập PIN mới thì kiểm tra lại với EasySign trước khi lưu. */
export class UpdateSigningCertificateDto {
    @IsString()
    @IsNotEmpty()
    @MaxLength(120)
    label!: string

    @IsOptional()
    @IsString()
    @MaxLength(64)
    pin?: string

    @IsOptional()
    @IsInt()
    @Min(1)
    templateId?: number | null

    @IsArray()
    @ArrayMaxSize(200)
    @IsUUID('all', { each: true })
    userIds!: string[]

    @IsBoolean()
    active!: boolean
}

export class SignDocumentDto {
    @IsUUID()
    certificateId!: string

    /** Chỉ cần khi tài khoản EasySign bật OTP. */
    @IsOptional()
    @IsString()
    @Matches(/^\d{4,10}$/, { message: 'Mã OTP chỉ gồm chữ số.' })
    otpCode?: string
}

export class ReviewBuyerSignatureDto {
    @IsBoolean()
    accept!: boolean

    @IsString()
    @MaxLength(1000)
    note!: string
}
