import { Body, Controller, Get, Param, Post, Put, Query, Req, Res, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request, Response } from 'express'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesInvoicesService } from './sales-invoices.service'
import { ScopedActor } from './sales-warehouse-scope.service'
import {
    CancelSalesInvoiceDto,
    CreateAdjustmentInvoiceDto,
    InvoiceSourceDto,
    IssueSalesInvoiceDto,
    ListSalesInvoicesQueryDto,
    ListUnissuedSalesInvoicesQueryDto,
    ActivateInvoiceEnvironmentDto,
    InvoiceDocumentFileQueryDto,
    MisaTemplatesQueryDto,
    UpdateInvoiceProviderConfigDto,
    VerifyMisaOtpDto,
    ReviewInvoiceChangeDto,
    UpdateAdjustReplaceReasonDto,
} from './dto/sales-invoice.dto'

function actorFrom(req: Request): ScopedActor {
    const auth = (req.session as any)?.auth
    return {
        userId: auth?.userId ?? (req as any).user?.id ?? null,
        permissions: auth?.permissions ?? [],
        scopes: auth?.scopes ?? [],
    }
}

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-invoices')
export class SalesInvoicesController {
    constructor(private readonly service: SalesInvoicesService) {}

    @Get()
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    list(@Query() query: ListSalesInvoicesQueryDto) {
        return this.service.list(query)
    }

    @Get('unissued')
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    unissued(@Query() query: ListUnissuedSalesInvoicesQueryDto) {
        return this.service.listUnissued(query)
    }

    /** What the invoice would contain — reads what actually shipped, writes nothing. */
    @Post('preview')
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    preview(@Body() dto: InvoiceSourceDto) {
        return this.service.preview(dto)
    }

    @Post('misa-preview')
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    misaPreview(@Body() dto: InvoiceSourceDto) {
        return this.service.misaPreview(dto)
    }

    @Post(':id/misa-preview')
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    draftMisaPreview(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.draftMisaPreview(id)
    }

    /** Cấu hình MISA đang chạy. Phải khai TRƯỚC ':id', không thì bị nuốt thành một id. */
    @Get('settings')
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    settings() {
        return this.service.misaSettings()
    }

    /** Đổi cấu hình là đổi nơi hóa đơn bay tới, nên đòi quyền phát hành. */
    @Put('settings')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    updateSettings(@Body() dto: UpdateInvoiceProviderConfigDto, @Req() req: Request) {
        return this.service.updateMisaSettings(dto, actorFrom(req))
    }

    /** Chuyển môi trường đang dùng — tách riêng khỏi lưu, vì đây mới là hành động rủi ro. */
    @Put('settings/active')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    activateSettings(@Body() dto: ActivateInvoiceEnvironmentDto) {
        return this.service.activateMisaEnvironment(dto.environment)
    }

    /** Kiểm tra kết nối MISA của một môi trường: đăng nhập + lấy ký hiệu. Không phát hành gì. */
    @Post('settings/test-connection')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    testConnection(@Body() dto: ActivateInvoiceEnvironmentDto) {
        return this.service.testMisaConnection(dto.environment)
    }

    @Post('settings/otp')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    verifyOtp(@Body() dto: VerifyMisaOtpDto) {
        return this.service.verifyMisaOtp(dto.environment, dto.userId, dto.code)
    }

    @Get('settings/templates')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    templates(@Query() query: MisaTemplatesQueryDto) {
        return this.service.misaTemplates(query.environment, query.year)
    }

    /** Link xem bản PDF trên meInvoice — chỉ hóa đơn đã phát hành. */
    @Get(':id/document')
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    document(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.documentUrl(id)
    }

    /** Tải file gốc từ MISA: PDF có chữ ký số hoặc XML. */
    @Get(':id/document/file')
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    async documentFile(@Param('id', ParseUUIDPipe) id: string, @Query() query: InvoiceDocumentFileQueryDto, @Res() res: Response) {
        const file = await this.service.documentFile(id, query.type)
        res.setHeader('Content-Type', file.mimeType)
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
        return res.send(file.content)
    }

    @Get(':id/accounting-change')
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue, PERMISSIONS.sales.view, PERMISSIONS.sales.approveOrder, PERMISSIONS.sales.deliveryConfirm, PERMISSIONS.operations.warehouseManage)
    accountingChange(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.accountingChange(id, actorFrom(req))
    }

    @Post(':id/accounting-change/review')
    @RequirePermissions(PERMISSIONS.sales.view, PERMISSIONS.sales.approveOrder)
    reviewAccountingChange(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviewInvoiceChangeDto, @Req() req: Request) {
        return this.service.reviewAccountingChange(id, dto, actorFrom(req))
    }

    @Get(':id')
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.detail(id)
    }

    /** Creates the draft (and its number) before any call to MISA. */
    @Post('drafts')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    createDraft(@Body() dto: InvoiceSourceDto, @Req() req: Request) {
        return this.service.createDraft(dto, actorFrom(req))
    }

    /** Hóa đơn điều chỉnh nháp (tăng và/hoặc giảm) cho một phiếu điều chỉnh đơn bán đã duyệt. */
    @Post('adjustments')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    createAdjustmentDrafts(@Body() dto: CreateAdjustmentInvoiceDto, @Req() req: Request) {
        return this.service.createAdjustmentDrafts(dto.salesOrderAdjustmentId, actorFrom(req))
    }

    /** Đổi mã lý do CQT của hóa đơn điều chỉnh / thay thế còn nháp hoặc phát hành lỗi. */
    @Post(':id/reason-code')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    updateReasonCode(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateAdjustReplaceReasonDto, @Req() req: Request) {
        return this.service.updateAdjustReplaceReason(id, dto.reasonCode, actorFrom(req))
    }

    @Post(':id/issue')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    issue(@Param('id', ParseUUIDPipe) id: string, @Body() dto: IssueSalesInvoiceDto, @Req() req: Request) {
        return this.service.issue(id, actorFrom(req), dto)
    }

    /** Retry is the same call: it queries MISA first, so it can never double-publish. */
    @Post(':id/retry')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    retry(@Param('id', ParseUUIDPipe) id: string, @Body() dto: IssueSalesInvoiceDto, @Req() req: Request) {
        return this.service.issue(id, actorFrom(req), dto)
    }

    @Post(':id/cancel')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelSalesInvoiceDto, @Req() req: Request) {
        return this.service.cancel(id, dto, actorFrom(req))
    }
}
