import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import type { Request, Response } from 'express'
import { DocumentCheckQueryService } from './document-check-query.service'
import { DocumentCheckPrintService } from './document-check-print.service'
import { LoggedInGuard } from '../../auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { sessionUserId } from 'src/modules/document-signing/signing-settings.controller'
import {
    CommitLegacyImportDto,
    ConfirmDocumentSetsDto,
    DocumentCheckMarkDto,
    ListDocumentCheckQueryDto,
    PaperScanDto,
    PrintDocumentSetsDto,
    RefreshDocumentCheckDto,
    UndoReceivedDto,
    UpdateDocumentSetNoteDto,
} from './document-check.dto'
import { DocumentCheckService, REPRINT_REASONS } from './document-check.service'

/** Theo dõi chứng từ bán hàng: bộ chứng từ tháng của khách, gửi thư / nhận bản giấy, kế toán xác nhận. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-document-check')
export class DocumentCheckController {
    constructor(
        private readonly service: DocumentCheckService,
        private readonly query: DocumentCheckQueryService,
        private readonly printer: DocumentCheckPrintService,
    ) {}

    @Get('meta')
    @RequirePermissions(PERMISSIONS.sales.view)
    meta() {
        return { reprintReasons: REPRINT_REASONS }
    }

    /** Làm mới một khách trong tháng, hoặc mọi khách có phát sinh trong tháng. */
    @Post('refresh')
    @RequirePermissions(PERMISSIONS.sales.view)
    refresh(@Body() dto: RefreshDocumentCheckDto) {
        return dto.customerPartyId ? this.service.refresh(dto.customerPartyId, dto.month) : this.service.refreshMonth(dto.month)
    }

    @Get('sets')
    @RequirePermissions(PERMISSIONS.sales.view)
    list(@Query() query: ListDocumentCheckQueryDto) {
        return this.query.list(query)
    }

    /** Xuất Excel cùng cột với file "Danh sách chứng từ" cũ, theo bộ lọc đang xem. */
    @Get('export.xlsx')
    @RequirePermissions(PERMISSIONS.sales.view)
    async export(@Query() query: ListDocumentCheckQueryDto, @Res() res: Response) {
        const { buffer, fileName } = await this.query.exportExcel(query)
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`)
        res.end(buffer)
    }

    /** In bộ chứng từ tháng (bản giấy) của các bộ đã chọn — một file, có chặn in trùng. */
    @Post('print')
    @RequirePermissions(PERMISSIONS.sales.view)
    async print(@Body() dto: PrintDocumentSetsDto, @Req() req: Request, @Res() res: Response) {
        const { buffer, count } = await this.printer.printSets({ ...dto, userId: sessionUserId(req) })
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename="bo-chung-tu-${count}-to.pdf"`)
        res.end(buffer)
    }

    @Get('sets/:id')
    @RequirePermissions(PERMISSIONS.sales.view)
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.detail(id)
    }

    @Patch('sets/:id/note')
    @RequirePermissions(PERMISSIONS.sales.documentTrack)
    note(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateDocumentSetNoteDto) {
        return this.query.updateNote(id, dto.note ?? null)
    }

    /** Nhập file Excel "Danh sách chứng từ" cũ — bước 1: đọc, khớp khách, chưa ghi. */
    @Post('import/preview')
    @RequirePermissions(PERMISSIONS.sales.documentConfirm)
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } }))
    previewImport(@UploadedFile() file: Express.Multer.File | undefined) {
        if (!file?.buffer?.length) throw new BadRequestException({ code: 'IMPORT_FILE_REQUIRED', message: 'Chọn file Excel.' })
        return this.query.previewImport(file.buffer)
    }

    /** Bước 2: ghi các dòng đã khớp khách. */
    @Post('import')
    @RequirePermissions(PERMISSIONS.sales.documentConfirm)
    commitImport(@Body() dto: CommitLegacyImportDto, @Req() req: Request) {
        return this.query.commitImport(dto.rows, sessionUserId(req), dto.fileName)
    }

    @Post('mailed')
    @RequirePermissions(PERMISSIONS.sales.documentTrack)
    mailed(@Body() dto: DocumentCheckMarkDto, @Req() req: Request) {
        return this.service.markMailed({ ...dto, userId: sessionUserId(req) })
    }

    @Post('received')
    @RequirePermissions(PERMISSIONS.sales.documentTrack)
    received(@Body() dto: DocumentCheckMarkDto, @Req() req: Request) {
        return this.service.markReceived({ ...dto, userId: sessionUserId(req) })
    }

    /** Nhận bản giấy theo mã QR quét được (camera / file scan) hoặc số in gõ tay. */
    @Post('paper-scan')
    @RequirePermissions(PERMISSIONS.sales.documentTrack)
    paperScan(@Body() dto: PaperScanDto, @Req() req: Request) {
        return this.service.receivePaperScans({ ...dto, userId: sessionUserId(req) })
    }

    @Post('undo-received')
    @RequirePermissions(PERMISSIONS.sales.documentTrack)
    undoReceived(@Body() dto: UndoReceivedDto, @Req() req: Request) {
        return this.service.undoReceived({ ...dto, userId: sessionUserId(req) })
    }

    @Post('confirm')
    @RequirePermissions(PERMISSIONS.sales.documentConfirm)
    confirm(@Body() dto: ConfirmDocumentSetsDto, @Req() req: Request) {
        return this.service.confirm({ ...dto, userId: sessionUserId(req) })
    }
}
