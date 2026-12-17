import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors, ParseUUIDPipe } from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import type { Request, Response } from 'express'
import { memoryStorage } from 'multer'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import type { ScopedActor } from 'src/modules/sales/sales-warehouse-scope.service'
import { DailyDecisionDto, DailySessionQueryDto, DailySessionSearchDto, DailyVersionDto, parseImportDto } from './daily-reconciliation.dto'
import { DailyReconciliationService } from './daily-reconciliation.service'

type Uploaded = { originalname: string; mimetype: string; size: number; buffer: Buffer }
/** Multer decodes multipart file names as latin1; Vietnamese names ("HGK thiên phúc.xlsx") need re-decoding. */
const fileNameOf = (file: Uploaded) => Buffer.from(file.originalname, 'latin1').toString('utf8')
function actorFrom(req: Request): ScopedActor {
    const auth = (req.session as any)?.auth
    return { userId: auth?.userId ?? (req as any).user?.id ?? null, permissions: auth?.permissions ?? [], scopes: auth?.scopes ?? [] }
}

@Controller('daily-stock-reconciliations')
@UseGuards(LoggedInGuard, PermissionsGuard)
export class DailyReconciliationController {
    constructor(private readonly service: DailyReconciliationService) {}

    @Get('lookups')
    @RequirePermissions(PERMISSIONS.operations.view)
    lookups(@Req() req: Request) { return this.service.lookups(actorFrom(req)) }

    @Get('sessions')
    @RequirePermissions(PERMISSIONS.operations.view)
    list(@Query() query: DailySessionQueryDto, @Req() req: Request) { return this.service.list(actorFrom(req), query) }

    @Get('sessions/search')
    @RequirePermissions(PERMISSIONS.operations.view)
    search(@Query() query: DailySessionSearchDto, @Req() req: Request) { return this.service.search(actorFrom(req), query) }

    @Get('sessions/:id')
    @RequirePermissions(PERMISSIONS.operations.view)
    detail(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) { return this.service.detail(id, actorFrom(req)) }

    @Get('sessions/:id/files/:fileId')
    @RequirePermissions(PERMISSIONS.operations.view)
    async source(@Param('id', ParseUUIDPipe) id: string, @Param('fileId', ParseUUIDPipe) fileId: string, @Req() req: Request, @Res() res: Response) {
        const file = await this.service.source(id, fileId, actorFrom(req))
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`)
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.send(Buffer.from(file.source))
    }

    /** Reads a supplier file with no other input and returns what it contains, to prefill the import. */
    @Post('inspect')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } }))
    inspect(@UploadedFile() file: Uploaded) {
        return this.service.inspect(this.requireFile(file), fileNameOf(file))
    }

    @Post('sessions')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } }))
    create(@UploadedFile() file: Uploaded, @Body('options') raw: string, @Req() req: Request) {
        return this.service.save(this.requireFile(file), fileNameOf(file), parseImportDto(raw), actorFrom(req))
    }

    @Post('sessions/:id/import')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } }))
    replace(@Param('id', ParseUUIDPipe) id: string, @UploadedFile() file: Uploaded, @Body('options') raw: string, @Req() req: Request) {
        return this.service.save(this.requireFile(file), fileNameOf(file), parseImportDto(raw), actorFrom(req), id)
    }

    @Post('sessions/:id/refresh')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    refresh(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DailyVersionDto, @Req() req: Request) {
        return this.service.mutate(id, dto.version, actorFrom(req), 'REFRESH')
    }

    @Post('sessions/:id/decisions')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    decide(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DailyDecisionDto, @Req() req: Request) {
        return this.service.mutate(id, dto.version, actorFrom(req), 'DECIDE', dto)
    }

    @Delete('sessions/:id')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.remove(id, actorFrom(req))
    }

    @Post('sessions/:id/close')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    close(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DailyVersionDto, @Req() req: Request) {
        return this.service.mutate(id, dto.version, actorFrom(req), 'CLOSE')
    }

    private requireFile(file?: Uploaded): Buffer {
        if (!file?.buffer || !file.originalname.toLowerCase().endsWith('.xlsx')) {
            throw new BadRequestException('Chọn file Excel .xlsx (tối đa 8 MB).')
        }
        return file.buffer
    }
}
