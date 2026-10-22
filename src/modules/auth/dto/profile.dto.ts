import { Transform } from 'class-transformer'
import { IsByteLength, IsString, MaxLength, MinLength } from 'class-validator'

export class UpdateProfileDto {
    @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
    @IsString()
    @MinLength(1, { message: 'Vui lòng nhập tên hiển thị' })
    @MaxLength(100, { message: 'Tên hiển thị tối đa 100 ký tự' })
    name!: string
}

export class ChangePasswordDto {
    @IsString()
    @MinLength(1, { message: 'Vui lòng nhập mật khẩu hiện tại' })
    @MaxLength(1024)
    currentPassword!: string

    @IsString()
    @MinLength(8, { message: 'Mật khẩu mới cần ít nhất 8 ký tự' })
    @IsByteLength(0, 72, { message: 'Mật khẩu mới quá dài' })
    newPassword!: string
}
