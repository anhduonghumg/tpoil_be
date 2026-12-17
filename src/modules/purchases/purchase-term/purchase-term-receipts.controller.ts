import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UploadedFile, UploadedFiles, UseInterceptors, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import type { ScopedActor } from 'src/modules/sales/sales-warehouse-scope.service'
import { ReviewReceiptAdjustmentDto, ResubmitReceiptAdjustmentDto } from './dto/receipt-adjustment.dto'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { FileFieldsInterceptor, FileInterceptor, FilesInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import { CreateTermGoodsReceiptDto } from './dto/create-term-goods-receipt.dto'
import { UpdateTermGoodsReceiptDto } from './dto/update-term-goods-receipt.dto'
import { MAX_RECEIPT_FILES, PurchaseTermReceiptsService } from './purchase-term-receipts.service'

function actorFrom(req: Request): ScopedActor {
    const auth = (req.session as any)?.auth
    return { userId: auth?.userId ?? (req as any).user?.id ?? null, permissions: auth?.permissions ?? [], scopes: auth?.scopes ?? [] }
}

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-terms')
export class PurchaseTermReceiptsController {
    constructor(private readonly service: PurchaseTermReceiptsService) {}

    @Get(':orderId/receipts')
    @RequirePermissions(PERMISSIONS.purchases.view)
    listByOrder(@Param('orderId', ParseUUIDPipe) orderId: string) {
        return this.service.listByOrder(orderId)
    }

    @Post(':orderId/receipts/import-preview')
    @RequirePermissions(PERMISSIONS.purchases.update)
    @UseInterceptors(
        FileInterceptor('file', {
            storage: memoryStorage(),
            limits: { fileSize: 8 * 1024 * 1024 },
        }),
    )
    importReceiptDocumentPreview(@UploadedFile() file: Express.Multer.File, @Body('template') template: string) {
        if (!file) throw new BadRequestException('TERM_RECEIPT_DOCUMENT_FILE_REQUIRED')
        return this.service.importReceiptDocumentPreview(file, template)
    }

    /** Tối đa 3 file chứng từ ("files"); "file" đơn lẻ giữ cho client cũ. File đầu là chứng từ gốc của phiếu. */
    @Post(':orderId/receipts')
    @RequirePermissions(PERMISSIONS.purchases.update)
    @UseInterceptors(
        FileFieldsInterceptor(
            [
                { name: 'file', maxCount: 1 },
                { name: 'files', maxCount: MAX_RECEIPT_FILES },
            ],
            { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } },
        ),
    )
    create(
        @Param('orderId', ParseUUIDPipe) orderId: string,
        @Body() dto: CreateTermGoodsReceiptDto,
        @UploadedFiles() uploaded?: { file?: Express.Multer.File[]; files?: Express.Multer.File[] },
    ) {
        const files = [...(uploaded?.file ?? []), ...(uploaded?.files ?? [])]
        if (files.length > MAX_RECEIPT_FILES) {
            throw new BadRequestException({ code: 'TERM_RECEIPT_TOO_MANY_FILES', message: `Mỗi phiếu giao nhận lưu tối đa ${MAX_RECEIPT_FILES} file.` })
        }
        return this.service.create(orderId, dto, files)
    }

    @Get('receipts/:id')
    @RequirePermissions(PERMISSIONS.purchases.view)
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.findById(id)
    }

    @Patch('receipts/:id')
    @RequirePermissions(PERMISSIONS.purchases.update)
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTermGoodsReceiptDto, @Req() req: Request) {
        return this.service.update(id, dto, actorFrom(req))
    }

    @Get('receipts/:id/adjustment-requests')
    @RequirePermissions(PERMISSIONS.purchases.view)
    adjustmentHistory(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.receiptAdjustmentHistory(id)
    }

    @Post('receipts/:id/adjustment-requests')
    @RequirePermissions(PERMISSIONS.purchases.update)
    resubmitAdjustment(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ResubmitReceiptAdjustmentDto, @Req() req: Request) {
        return this.service.resubmitAdjustment(id, dto.reason, actorFrom(req))
    }

    @Get('receipt-adjustments')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    warehouseAdjustments(@Req() req: Request, @Query('page') page?: string, @Query('limit') limit?: string) {
        return this.service.listWarehouseAdjustments(actorFrom(req), Number(page ?? 1), Number(limit ?? 20))
    }

    @Post('receipt-adjustments/:requestId/review')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    reviewAdjustment(@Param('requestId', ParseUUIDPipe) id: string, @Body() dto: ReviewReceiptAdjustmentDto, @Req() req: Request) {
        return this.service.reviewAdjustment(id, dto, actorFrom(req))
    }

    /** Gắn / thay file chứng từ của phiếu (kể cả phiếu đã xác nhận). File cũ vào thùng rác Drive. */
    @Post('receipts/:id/source-file')
    @RequirePermissions(PERMISSIONS.purchases.update)
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
    replaceSourceFile(@Param('id', ParseUUIDPipe) id: string, @UploadedFile() file: Express.Multer.File) {
        return this.service.replaceSourceFile(id, file)
    }

    @Delete('receipts/:id/source-file')
    @RequirePermissions(PERMISSIONS.purchases.update)
    removeSourceFile(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.removeSourceFile(id)
    }

    @Get('receipts/:id/files')
    @RequirePermissions(PERMISSIONS.purchases.view)
    listAttachments(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.listAttachments(id)
    }

    @Post('receipts/:id/files')
    @RequirePermissions(PERMISSIONS.purchases.update)
    @UseInterceptors(FilesInterceptor('files', 10, { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
    addAttachments(@Param('id', ParseUUIDPipe) id: string, @UploadedFiles() files: Express.Multer.File[]) {
        return this.service.addAttachments(id, files)
    }

    @Post('receipts/:id/confirm')
    @RequirePermissions(PERMISSIONS.purchases.update)
    confirm(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.confirm(id)
    }

    @Post('receipts/:id/request-stock-in')
    @RequirePermissions(PERMISSIONS.purchases.update)
    requestStockIn(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.requestStockIn(id)
    }

    @Post('receipts/:id/void')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.purchases.cancel)
    void(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.void(id)
    }
}
