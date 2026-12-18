import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { CreateSupplierInvoiceDto, PostSupplierInvoiceDto, UpdateSupplierInvoiceDto } from './dto/supplier-invoice.dto'
import { SupplierInvoiceImportPdfDto } from './dto/import-pdf.dto'
import { FileInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import { SupplierInvoicesService } from './supplier-invoices.service'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { ModuleName } from 'src/common/decorators/module-name.decorator'
import { MODULE_CODES } from 'src/common/constants/modules'

@UseGuards(LoggedInGuard, PermissionsGuard)
// @UseInterceptors(AuditInterceptor)
@ModuleName(MODULE_CODES.SUPPLIER_INVOICE)
@Controller('supplier-invoices')
export class SupplierInvoicesController {
    constructor(private readonly service: SupplierInvoicesService) {}

    @Get()
    detailByQuery(@Query('id') id: string) {
        return this.service.detail(id)
    }

    @Post()
    create(@Body() dto: CreateSupplierInvoiceDto) {
        return this.service.create(dto)
    }

    @Post('import-pdf')
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage() }))
    importPdf(@UploadedFile() file: Express.Multer.File, @Body() dto: SupplierInvoiceImportPdfDto) {
        return this.service.importPdf({
            supplierCustomerId: dto.supplierCustomerId,
            purchaseOrderId: dto.purchaseOrderId,
            file,
        })
    }

    /** Chỉ đọc số / ký hiệu / ngày trên PDF; file đã lưu ở hồ sơ đơn. */
    @Post('parse-pdf')
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
    parsePdf(@UploadedFile() file: Express.Multer.File) {
        return this.service.parsePdf(file)
    }

    @Get('import-pdf/result/:runId')
    getImportPdfResult(@Param('runId') runId: string) {
        return this.service.getImportPdfResult(runId)
    }

    @Get(':id')
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.detail(id)
    }

    @Patch(':id')
    @RequirePermissions(PERMISSIONS.purchases.update)
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateSupplierInvoiceDto) {
        return this.service.update(id, dto)
    }

    @Delete(':id')
    @RequirePermissions(PERMISSIONS.purchases.update)
    remove(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.remove(id)
    }

    @Post(':id/post')
    post(@Param('id', ParseUUIDPipe) id: string, @Body() dto: PostSupplierInvoiceDto, @Req() req: Request) {
        const permissions = new Set<string>((req.session as any)?.auth?.permissions ?? [])
        const canPostMisa = permissions.has(PERMISSIONS.system.rbacAdmin) || (
            permissions.has(PERMISSIONS.purchases.update) && permissions.has(PERMISSIONS.purchases.view) &&
            (permissions.has(PERMISSIONS.purchases.inputView) || permissions.has(PERMISSIONS.purchases.inputSync))
        )
        return this.service.post(id, dto, (req as any).user?.id, canPostMisa)
    }

    /** Bỏ ghi sổ để sửa lại hóa đơn. */
    @Post(':id/unpost')
    @RequirePermissions(PERMISSIONS.purchases.update)
    unpost(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.unpost(id, (req as any).user?.id)
    }
}
