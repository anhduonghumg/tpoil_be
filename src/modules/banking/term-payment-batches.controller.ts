import { Body, Controller, Get, Param, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { FileInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { CreateTermPaymentBatchDto, MatchTermPaymentBatchItemDto, QueryTermPaymentBatchesDto, UploadTermPaymentBatchFileDto } from './dto/term-payment-batch.dto'
import { TermPaymentBatchesService } from './term-payment-batches.service'

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('banking/term-payment-batches')
export class TermPaymentBatchesController {
    constructor(private readonly service: TermPaymentBatchesService) {}

    @Get('pending-requests')
    @RequirePermissions(PERMISSIONS.banking.view)
    pendingRequests() {
        return this.service.listPendingPaymentRequests()
    }

    @Get()
    @RequirePermissions(PERMISSIONS.banking.view)
    list(@Query() query: QueryTermPaymentBatchesDto) {
        return this.service.listBatches(query)
    }

    @Post()
    @RequirePermissions(PERMISSIONS.banking.update)
    create(@Body() dto: CreateTermPaymentBatchDto) {
        return this.service.createBatch(dto)
    }

    @Get(':id')
    @RequirePermissions(PERMISSIONS.banking.view)
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.detail(id)
    }

    @Post(':id/send')
    @RequirePermissions(PERMISSIONS.banking.update)
    send(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.markSent(id)
    }

    @Post(':id/files')
    @RequirePermissions(PERMISSIONS.banking.update)
    @UseInterceptors(
        FileInterceptor('file', {
            storage: memoryStorage(),
            limits: {
                fileSize: 8 * 1024 * 1024,
            },
        }),
    )
    uploadFile(@Param('id', ParseUUIDPipe) id: string, @UploadedFile() file: Express.Multer.File, @Body() dto: UploadTermPaymentBatchFileDto) {
        return this.service.uploadFile(id, file, dto)
    }

    @Post(':id/items/:itemId/match')
    @RequirePermissions(PERMISSIONS.banking.update)
    matchItem(@Param('id', ParseUUIDPipe) id: string, @Param('itemId') itemId: string, @Body() dto: MatchTermPaymentBatchItemDto) {
        return this.service.matchItem(id, itemId, dto)
    }

    @Post(':id/items/:itemId/confirm-paid')
    @RequirePermissions(PERMISSIONS.banking.update)
    confirmItemPaid(@Param('id', ParseUUIDPipe) id: string, @Param('itemId') itemId: string) {
        return this.service.confirmItemPaid(id, itemId)
    }

    @Post(':id/items/:itemId/unmatch')
    @RequirePermissions(PERMISSIONS.banking.update)
    unmatchItem(@Param('id', ParseUUIDPipe) id: string, @Param('itemId') itemId: string, @Req() req: Request) {
        return this.service.unmatchItem(id, itemId, (req as any).user?.id)
    }

    @Post(':id/cancel')
    @RequirePermissions(PERMISSIONS.banking.update)
    cancel(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.cancelBatch(id, (req as any).user?.id)
    }
}
