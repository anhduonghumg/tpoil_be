import { BadRequestException, Body, Controller, Get, Post, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import { Type } from 'class-transformer'
import { IsInt, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, Min } from 'class-validator'
import { memoryStorage } from 'multer'
import type { Request } from 'express'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { DocumentSigningService } from './document-signing.service'
import { sessionUserId } from './signing-settings.controller'

/** Trường đi kèm file (multipart → chuỗi, đổi sang số). Tọa độ: point PDF, gốc dưới-trái của trang. */
export class SignUploadedFileDto {
    @IsUUID() certificateId!: string
    @Type(() => Number) @IsInt() @Min(1) page!: number
    @Type(() => Number) @IsNumber() @Min(0) x!: number
    @Type(() => Number) @IsNumber() @Min(0) y!: number
    @Type(() => Number) @IsNumber() @Min(40) @Max(600) width!: number
    @Type(() => Number) @IsNumber() @Min(20) @Max(400) height!: number
    @IsOptional() @IsString() @Matches(/^\d{4,10}$/, { message: 'Mã OTP chỉ gồm chữ số.' }) otpCode?: string
}

/**
 * Module Ký số → Tự ký file: ký một PDF bất kỳ người dùng tải lên. Không đòi quyền nghiệp vụ —
 * chốt chặn là danh sách người được ký của chứng thư (kiểm tra trong DocumentSigningService).
 */
@UseGuards(LoggedInGuard)
@Controller('signing/files')
export class SigningFilesController {
    constructor(private readonly signing: DocumentSigningService) {}

    /** Chứng thư người dùng được ký + môi trường đang dùng. */
    @Get('meta')
    meta(@Req() req: Request) {
        return this.signing.signerOptions(sessionUserId(req))
    }

    @Post('sign')
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } }))
    sign(@UploadedFile() file: Express.Multer.File, @Body() dto: SignUploadedFileDto, @Req() req: Request) {
        if (!file?.buffer?.length) throw new BadRequestException({ code: 'SIGNING_FILE_REQUIRED', message: 'Chọn file PDF cần ký.' })
        return this.signing.signUploadedFile({
            pdf: file.buffer,
            originalName: Buffer.from(file.originalname, 'latin1').toString('utf8'),
            slot: { page: dto.page, x: dto.x, y: dto.y, width: dto.width, height: dto.height },
            certificateId: dto.certificateId,
            userId: sessionUserId(req),
            otpCode: dto.otpCode,
        })
    }
}
