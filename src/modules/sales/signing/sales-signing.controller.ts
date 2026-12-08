import {
    BadRequestException,
    Body,
    Controller,
    ForbiddenException,
    Get,
    Param,
    ParseUUIDPipe,
    Post,
    Query,
    Req,
    Res,
    UploadedFile,
    UploadedFiles,
    UseGuards,
    UseInterceptors,
} from '@nestjs/common'
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import type { Request, Response } from 'express'
import { LoggedInGuard } from '../../auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { DocumentSigningService, SIGN_NOW_LIMIT } from 'src/modules/document-signing/document-signing.service'
import { BuyerSignatureService, MAX_BUYER_PDF_BYTES } from 'src/modules/document-signing/buyer-signature.service'
import { ReviewBuyerSignatureDto } from 'src/modules/document-signing/dto/signing-settings.dto'
import { sessionUserId } from 'src/modules/document-signing/signing-settings.controller'
import { SalesDocumentsPrintService } from '../print-templates/sales-documents-print.service'
import {
    EnqueueOrdersDto,
    EnqueueSigningDto,
    ListSigningQueryDto,
    SigningIdsDto,
    SigningSourceQueryDto,
    SigningZipDto,
    SignNowDto,
    SignSigningDto,
} from './sales-signing.dto'

function granted(req: Request) {
    return new Set<string>(((req.session as any)?.auth?.permissions as string[] | undefined) ?? [])
}
const has = (req: Request, perm: string) => {
    const perms = granted(req)
    return perms.has(PERMISSIONS.system.rbacAdmin) || perms.has(perm)
}

function sendPdf(res: Response, buffer: Buffer, fileName: string, download = false) {
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(fileName)}`)
    res.end(buffer)
}

/**
 * Màn Ký số của bán hàng: "In (KS)" đưa chứng từ vào hàng chờ, người có quyền ký chọn nhiều rồi ký;
 * bản đã ký tải ZIP theo khách; bản khách gửi lại tải lên để kiểm tra.
 */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-signing')
export class SalesSigningController {
    constructor(
        private readonly signing: DocumentSigningService,
        private readonly buyer: BuyerSignatureService,
        private readonly documents: SalesDocumentsPrintService,
    ) {}

    @Get('meta')
    @RequirePermissions(PERMISSIONS.sales.view)
    async meta(@Req() req: Request) {
        return { types: this.signing.labels(), ...(await this.signing.signerOptions(sessionUserId(req))) }
    }

    @Get('items')
    @RequirePermissions(PERMISSIONS.sales.view)
    list(@Query() query: ListSigningQueryDto) {
        return this.signing.list(query)
    }

    /** "In (KS)": đưa chứng từ vào hàng chờ; có `signNow` thì ký luôn. */
    @Post('queue')
    @RequirePermissions(PERMISSIONS.sales.view)
    async enqueue(@Body() dto: EnqueueSigningDto, @Req() req: Request) {
        if (dto.items.some((i) => i.type === 'DEBT_RECONCILIATION') && !has(req, PERMISSIONS.sales.receivableView)) {
            throw new ForbiddenException('Bạn không có quyền xem công nợ để lập biên bản đối chiếu.')
        }
        return this.enqueueAndMaybeSign(dto.items, dto.signNow, req)
    }

    @Post('queue/orders')
    @RequirePermissions(PERMISSIONS.sales.view)
    async enqueueOrders(@Body() dto: EnqueueOrdersDto, @Req() req: Request) {
        const ids = await this.documents.orderIdsForSigning(dto)
        if (!ids.length) throw new BadRequestException({ code: 'PRINT_BATCH_EMPTY', message: 'Không có đơn đã duyệt nào khớp điều kiện.' })
        const templateId = dto.kinds.length === 1 ? dto.templateId : undefined
        return this.enqueueAndMaybeSign(
            ids.map((orderId) => ({ type: 'SALES_ORDER', params: { orderId, ...(templateId ? { templateId } : {}) } })),
            dto.signNow,
            req,
        )
    }

    private async enqueueAndMaybeSign(items: { type: string; params: Record<string, unknown> }[], signNow: SignNowDto | undefined, req: Request) {
        const userId = sessionUserId(req)
        const queued = await this.signing.enqueue(items, userId)
        if (!signNow) return { ...queued }
        if (!has(req, PERMISSIONS.sales.sign)) throw new ForbiddenException('Bạn không có quyền ký số.')
        const ids = [...queued.created, ...queued.pending].map((r) => r.id)
        if (!ids.length) return { ...queued }
        const signed = await this.signing.sign({ ids, certificateId: signNow.certificateId, otpCode: signNow.otpCode, userId, wait: ids.length <= SIGN_NOW_LIMIT })
        return { ...queued, signing: signed }
    }

    @Post('sign')
    @RequirePermissions(PERMISSIONS.sales.sign)
    sign(@Body() dto: SignSigningDto, @Req() req: Request) {
        // Ít chứng từ (≤ 3): ký ngay, trả kết quả luôn (~2 giây/cái); nhiều hơn mới giao worker ký nền.
        return this.signing.sign({
            ids: dto.ids,
            certificateId: dto.certificateId,
            otpCode: dto.otpCode,
            userId: sessionUserId(req),
            wait: dto.ids.length <= SIGN_NOW_LIMIT,
        })
    }

    @Post('cancel')
    @RequirePermissions(PERMISSIONS.sales.view)
    cancel(@Body() dto: SigningIdsDto, @Req() req: Request) {
        return this.signing.cancel(dto.ids, sessionUserId(req))
    }

    @Get('items/:id/preview')
    @RequirePermissions(PERMISSIONS.sales.view)
    async preview(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
        const file = await this.signing.preview(id)
        sendPdf(res, file.buffer, file.fileName)
    }

    @Get('items/:id/pdf')
    @RequirePermissions(PERMISSIONS.sales.view)
    async pdf(@Param('id', ParseUUIDPipe) id: string, @Query('download') download: string | undefined, @Res() res: Response) {
        const file = await this.signing.signedFile(id)
        // ?download=1: tải về máy để gửi khách (Zalo…) — ghi nhận "đã gửi"; không có thì chỉ mở xem.
        if (download === '1') await this.signing.markSent([id])
        sendPdf(res, file.buffer, file.fileName, download === '1')
    }

    @Post('zip')
    @RequirePermissions(PERMISSIONS.sales.view)
    async zip(@Body() dto: SigningZipDto, @Res() res: Response) {
        const ids = dto.ids?.length ? dto.ids : dto.filter ? await this.signing.idsFor(dto.filter) : []
        if (!ids.length) throw new BadRequestException({ code: 'ZIP_EMPTY', message: 'Không có bản đã ký nào để tải.' })
        const { stream, fileName } = await this.signing.zip(ids)
        await this.signing.markSent(ids)
        res.setHeader('Content-Type', 'application/zip')
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`)
        stream.pipe(res)
    }

    /** Mọi bản ký của một chứng từ + chứng từ hiện ký được không (hộp thoại ký số trên màn nghiệp vụ). */
    @Get('source')
    @RequirePermissions(PERMISSIONS.sales.view)
    async source(@Query() query: SigningSourceQueryDto, @Req() req: Request) {
        const rows = await this.signing.forSource(query.type, query.key)
        const latestParams = (rows.find((r) => r.party === 'SELLER') as { params?: unknown } | undefined)?.params
        const params = query.type === 'SALES_ORDER' ? { orderId: query.key } : ((latestParams as Record<string, unknown> | undefined) ?? null)
        let current: { hash: string; blocked?: string } | null = null
        if (params) {
            try {
                const doc = await this.signing.provider(query.type).resolve(params)
                current = { hash: doc.hash, blocked: doc.blocked }
            } catch {
                current = null
            }
        }
        const options = await this.signing.signerOptions(sessionUserId(req))
        return {
            ...options,
            canSign: current ? !current.blocked : false,
            blockedReason: current?.blocked ?? null,
            documents: rows.map((row) => ({ ...row, stale: current ? row.sourceHash !== current.hash : false })),
        }
    }

    /** Nhân viên tải lên bản khách đã ký (Zalo, email…) cho một chứng từ. */
    @Post('source/buyer-upload')
    @RequirePermissions(PERMISSIONS.sales.update, PERMISSIONS.sales.sign)
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: MAX_BUYER_PDF_BYTES, files: 1 } }))
    buyerUpload(@Query() query: SigningSourceQueryDto, @UploadedFile() file: Express.Multer.File, @Req() req: Request) {
        if (!file?.buffer?.length) throw new BadRequestException({ code: 'BUYER_FILE_REQUIRED', message: 'Chọn file PDF khách đã ký.' })
        return this.buyer.receive({
            sourceType: query.type,
            sourceKey: query.key,
            pdf: file.buffer,
            originalFilename: Buffer.from(file.originalname, 'latin1').toString('utf8'),
            channel: 'STAFF_UPLOAD',
            userId: sessionUserId(req),
        })
    }

    /**
     * "Nhận bản khách ký": PDF lẻ, nhiều PDF, ZIP hoặc RAR (cả gói cuối tháng). Hệ thống tự nhận chứng từ của
     * từng file (không cần tên file), kiểm tra như nhận từng file, trả kết quả từng file.
     */
    @Post('intake')
    @RequirePermissions(PERMISSIONS.sales.update, PERMISSIONS.sales.sign)
    @UseInterceptors(FilesInterceptor('files', 50, { storage: memoryStorage(), limits: { fileSize: 100 * 1024 * 1024, files: 50 } }))
    intake(@UploadedFiles() files: Express.Multer.File[], @Req() req: Request) {
        if (!files?.length) throw new BadRequestException({ code: 'BUYER_FILE_REQUIRED', message: 'Chọn file khách gửi lại (PDF, ZIP hoặc RAR).' })
        return this.buyer.receiveMany(
            files.map((file) => ({ name: Buffer.from(file.originalname, 'latin1').toString('utf8'), buffer: file.buffer })),
            sessionUserId(req),
        )
    }

    @Post('items/:id/review')
    @RequirePermissions(PERMISSIONS.sales.sign)
    review(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviewBuyerSignatureDto, @Req() req: Request) {
        return this.buyer.review({ documentId: id, accept: dto.accept, note: dto.note, userId: sessionUserId(req) })
    }
}
