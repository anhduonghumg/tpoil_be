import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    Param,
    ParseUUIDPipe,
    Post,
    Put,
    Query,
    Req,
    Res,
    UploadedFile,
    UseGuards,
    UseInterceptors,
} from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import type { Request, Response } from 'express'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SigningSettingsService } from './signing-settings.service'
import { DocumentSigningService } from './document-signing.service'
import { SigningTrustService } from './signing-trust.service'
import {
    CreateSigningCertificateDto,
    SigningEnvironmentDto,
    UpdateSigningCertificateDto,
    UpdateSigningConnectionDto,
} from './dto/signing-settings.dto'

export function sessionUserId(req: Request): string {
    const id = (req.session as any)?.auth?.userId
    if (typeof id !== 'string' || !id) throw new BadRequestException('SIGNING_USER_REQUIRED')
    return id
}

/** Màn Quản trị → Ký số HSM. Chỉ quyền cấu hình ký số; quyền ký (VD sales.sign) không đủ. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.system.signingConfigure)
@Controller('signing/settings')
export class SigningSettingsController {
    constructor(
        private readonly settings: SigningSettingsService,
        private readonly signing: DocumentSigningService,
        private readonly trust: SigningTrustService,
    ) {}

    @Get()
    get() {
        return this.settings.settings()
    }

    @Put('connection')
    updateConnection(@Body() dto: UpdateSigningConnectionDto, @Req() req: Request) {
        return this.settings.updateConnection(dto, sessionUserId(req))
    }

    /** Chuyển môi trường đang dùng — tách khỏi lưu vì đây mới là hành động rủi ro. */
    @Put('active')
    activate(@Body() dto: SigningEnvironmentDto, @Req() req: Request) {
        return this.settings.activate(dto.environment, sessionUserId(req))
    }

    @Post('test-connection')
    testConnection(@Body() dto: SigningEnvironmentDto) {
        return this.settings.testConnection(dto.environment)
    }

    @Get('templates')
    templates(@Query() dto: SigningEnvironmentDto) {
        return this.settings.templates(dto.environment)
    }

    @Post('certificates')
    createCertificate(@Body() dto: CreateSigningCertificateDto, @Req() req: Request) {
        return this.settings.createCertificate(dto, sessionUserId(req))
    }

    @Put('certificates/:id')
    updateCertificate(
        @Param('id', ParseUUIDPipe) id: string,
        @Body() dto: UpdateSigningCertificateDto,
        @Req() req: Request,
    ) {
        return this.settings.updateCertificate(id, dto, sessionUserId(req))
    }

    /** Chứng thư gốc tin cậy để kiểm tra chữ ký khách (VD Root CA quốc gia). */
    @Get('trusted-roots')
    trustedRoots() {
        return this.trust.listRoots()
    }

    @Post('trusted-roots')
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 64 * 1024, files: 1 } }))
    addTrustedRoot(@UploadedFile() file: Express.Multer.File, @Req() req: Request) {
        if (!file?.buffer?.length) throw new BadRequestException({ code: 'ROOT_CERT_REQUIRED', message: 'Chọn file chứng thư (.cer/.crt).' })
        return this.trust.addRoot(file.buffer, sessionUserId(req))
    }

    @Delete('trusted-roots/:id')
    removeTrustedRoot(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.trust.removeRoot(id, sessionUserId(req))
    }

    /** Ký thử một trang mẫu, trả PDF đã ký để mở xem chữ ký. Không lưu. */
    @Post('certificates/:id/test-sign')
    async testSign(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
        const { pdf, verification } = await this.signing.testSign(id)
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Cache-Control', 'private, no-store')
        res.setHeader('Content-Disposition', 'inline; filename="ky-thu.pdf"')
        res.setHeader('X-Signing-Warnings', encodeURIComponent(JSON.stringify(verification.warnings)))
        res.end(pdf)
    }
}
