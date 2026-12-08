import { Transform, Type } from 'class-transformer'
import {
    ArrayMaxSize,
    ArrayMinSize,
    IsArray,
    IsBoolean,
    IsEmail,
    IsIn,
    IsInt,
    IsOptional,
    IsString,
    Max,
    MaxLength,
    Min,
    ValidateIf,
    ValidateNested,
} from 'class-validator'

const emails = ({ value }: { value: unknown }) =>
    Array.isArray(value)
        ? [...new Set(value.map((item) => String(item ?? '').trim().toLowerCase()).filter(Boolean))]
        : value

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value)

/**
 * Hộp thư gửi: SYSTEM = tài khoản mail hệ thống (.env); CUSTOM = tài khoản SMTP riêng.
 * Mật khẩu để trống khi sửa = giữ mật khẩu đã lưu.
 */
export class MoitSenderDto {
    @IsIn(['SYSTEM', 'CUSTOM'])
    mode!: 'SYSTEM' | 'CUSTOM'

    @ValidateIf((o: MoitSenderDto) => o.mode === 'CUSTOM')
    @Transform(trim)
    @IsEmail({}, { message: 'Email gửi không hợp lệ' })
    fromEmail?: string

    @IsOptional()
    @Transform(trim)
    @IsString()
    @MaxLength(120)
    fromName?: string

    @ValidateIf((o: MoitSenderDto) => o.mode === 'CUSTOM')
    @Transform(trim)
    @IsString()
    @MaxLength(200)
    host?: string

    @ValidateIf((o: MoitSenderDto) => o.mode === 'CUSTOM')
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(65535)
    port?: number

    @IsOptional()
    @IsBoolean()
    secure?: boolean

    /** Tài khoản đăng nhập SMTP; bỏ trống = dùng email gửi. */
    @IsOptional()
    @Transform(trim)
    @IsString()
    @MaxLength(200)
    user?: string

    @IsOptional()
    @IsString()
    @MaxLength(200)
    password?: string
}

/** Cài đặt email nhận quyết định điều chỉnh giá của Bộ Công Thương, và hộp thư gửi đi. */
export class MoitEmailSettingDto {
    @Transform(emails)
    @IsArray()
    @ArrayMinSize(1, { message: 'Cần ít nhất một email nhận' })
    @ArrayMaxSize(10)
    @IsEmail({}, { each: true, message: 'Email không hợp lệ' })
    to!: string[]

    @IsOptional()
    @Transform(emails)
    @IsArray()
    @ArrayMaxSize(10)
    @IsEmail({}, { each: true, message: 'Email CC không hợp lệ' })
    cc?: string[]

    @IsOptional()
    @ValidateNested()
    @Type(() => MoitSenderDto)
    sender?: MoitSenderDto
}

/** Gửi một bảng giá: mặc định lấy người nhận theo cài đặt; sửa được tiêu đề / nội dung cho lần gửi này. */
export class SendMoitEmailDto {
    @IsOptional()
    @Transform(emails)
    @IsArray()
    @ArrayMinSize(1, { message: 'Cần ít nhất một email nhận' })
    @ArrayMaxSize(10)
    @IsEmail({}, { each: true, message: 'Email không hợp lệ' })
    to?: string[]

    @IsOptional()
    @Transform(emails)
    @IsArray()
    @ArrayMaxSize(10)
    @IsEmail({}, { each: true, message: 'Email CC không hợp lệ' })
    cc?: string[]

    @IsOptional()
    @IsString()
    @MaxLength(300)
    subject?: string

    @IsOptional()
    @IsString()
    @MaxLength(5000)
    body?: string
}
