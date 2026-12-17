import { BadRequestException, Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common'
import type { Request, Response } from 'express'
import { SalesOrderKind } from '@prisma/client'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesOrdersService } from './sales-orders.service'
import { NccReleaseListService } from './ncc-release-list.service'
import { NccReleaseListQueryDto } from './dto/ncc-release-list.dto'
import { SalesOrderWorkflowService, SalesActor } from './sales-order-workflow.service'
import { SalesOrderPrintService } from './sales-order-print.service'
import { DocumentCheckService } from './document-check/document-check.service'
import { sessionUserId } from 'src/modules/document-signing/signing-settings.controller'
import { REPRINT_REASON_KEYS, type ReprintReason } from './document-check/document-check.reasons'
import {
    AdjustDraftLineDiscountDto,
    ApplyAnnouncedDiscountsDto,
    CancelSalesOrderDto,
    CreateSalesOrderDto,
    CreateSalesOrderFromPurchaseDto,
    CreditPreviewQueryDto,
    ListSalesOrdersQueryDto,
    MergeSalesOrdersDto,
    PrintSalesOrdersDto,
    SplitSalesOrderDto,
    SubmitSalesOrdersDto,
    UpdateSalesOrderDto,
} from './dto/sales-order.dto'

function actorFrom(req: Request): SalesActor {
    const auth = (req.session as any)?.auth
    return {
        userId: auth?.userId ?? (req as any).user?.id ?? null,
        permissions: auth?.permissions ?? [],
        scopes: auth?.scopes ?? [],
    }
}

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-orders')
export class SalesOrdersController {
    constructor(
        private readonly service: SalesOrdersService,
        private readonly workflow: SalesOrderWorkflowService,
        private readonly print$: SalesOrderPrintService,
        private readonly documentCheck: DocumentCheckService,
        private readonly nccReleaseList: NccReleaseListService,
    ) {}

    @Get()
    list(@Query() query: ListSalesOrdersQueryDto) {
        return this.service.list(query)
    }

    @Get('status-counts')
    statusCounts(@Query() query: ListSalesOrdersQueryDto) {
        return this.service.statusCounts(query)
    }

    /** Lệnh xuất đơn mã NCC theo ngày (gồm cả đơn chưa duyệt) để copy gửi kho. Khai trước `:id`. */
    @Get('ncc-release-list')
    @RequirePermissions(PERMISSIONS.sales.view)
    nccReleases(@Query() query: NccReleaseListQueryDto) {
        return this.nccReleaseList.list(query)
    }

    /**
     * Công nợ của khách nếu lưu đơn này — màn nhập đơn gọi trước khi lưu để cảnh báo.
     *
     * Quyền theo sales.create/update chứ không theo quyền xem công nợ: người nhập đơn cần
     * thấy con số này để biết đơn sẽ phải qua kế toán công nợ, nhưng không vì thế mà được
     * mở màn quản lý hạn mức.
     *
     * Phải khai TRƯỚC @Get(':id'), không thì "credit-preview" bị nhận là id.
     */
    @Get('credit-preview')
    @RequirePermissions(PERMISSIONS.sales.create, PERMISSIONS.sales.update)
    creditPreview(@Query() query: CreditPreviewQueryDto) {
        return this.service.creditPreview({
            customerPartyId: query.customerPartyId,
            orderValue: Number(query.orderValue ?? 0),
            excludeOrderId: query.excludeOrderId,
        })
    }

    @Get(':id')
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.detail(id)
    }

    /** Gộp các đơn nháp cùng khách, cùng ngày ("Đơn 1, 2, 3…" của khách) thành một đơn. */
    @Post('merge')
    @RequirePermissions(PERMISSIONS.sales.update)
    merge(@Body() dto: MergeSalesOrdersDto, @Req() req: Request) {
        return this.workflow.mergeDrafts(dto.ids, actorFrom(req))
    }

    /** Gửi duyệt nhiều đơn nháp; đơn nào vướng thì nằm lại nháp kèm lý do. */
    @Post('submit-batch')
    @RequirePermissions(PERMISSIONS.sales.submit)
    submitBatch(@Body() dto: SubmitSalesOrdersDto, @Req() req: Request) {
        return this.workflow.submitMany(dto.ids, actorFrom(req))
    }

    /** Áp CK công bố theo ngày đơn cho các đơn nháp đã chọn; CK điều chỉnh giữ nguyên. */
    @Post('apply-announced-discounts')
    @RequirePermissions(PERMISSIONS.sales.update)
    applyAnnouncedDiscounts(@Body() dto: ApplyAnnouncedDiscountsDto, @Req() req: Request) {
        return this.workflow.applyAnnouncedDiscounts(dto.ids, actorFrom(req))
    }

    /** Sửa CK gốc / CK điều chỉnh của một dòng đơn nháp ngay trên bảng Nháp. */
    @Patch('lines/:lineId/discount')
    @RequirePermissions(PERMISSIONS.sales.update)
    adjustDraftLineDiscount(
        @Param('lineId') lineId: string,
        @Body() dto: AdjustDraftLineDiscountDto,
        @Req() req: Request,
    ) {
        return this.workflow.adjustDraftLineDiscount(lineId, dto, actorFrom(req))
    }

    /** Tách các dòng đã chọn của một đơn nháp sang một đơn nháp mới. */
    @Post(':id/split')
    @RequirePermissions(PERMISSIONS.sales.update)
    split(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SplitSalesOrderDto, @Req() req: Request) {
        return this.workflow.splitDraft(id, dto.lineIds, actorFrom(req))
    }

    /** Single create endpoint dispatching by kind (spec v1.2 §14). */
    @Post()
    @RequirePermissions(PERMISSIONS.sales.create)
    create(@Body() dto: CreateSalesOrderDto, @Req() req: Request) {
        const actor = actorFrom(req)
        if (
            !dto.kind ||
            dto.kind === SalesOrderKind.SINGLE ||
            dto.kind === SalesOrderKind.LOT ||
            dto.kind === SalesOrderKind.DAY_TRADE
        ) {
            return this.workflow.createInternal(
                { ...dto, kind: dto.kind ?? SalesOrderKind.DAY_TRADE },
                actor,
            )
        }
        return this.service.create(dto, actor.userId)
    }

    @Patch(':id')
    @RequirePermissions(PERMISSIONS.sales.update)
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateSalesOrderDto, @Req() req: Request) {
        return this.workflow.updateDraft(id, dto, actorFrom(req))
    }

    @Delete(':id')
    @RequirePermissions(PERMISSIONS.sales.delete)
    remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.workflow.deleteDraft(id, actorFrom(req))
    }

    @Get(':id/checks')
    @RequirePermissions(PERMISSIONS.sales.view)
    checks(@Param('id', ParseUUIDPipe) id: string) {
        return this.workflow.previewChecks(id)
    }

    /**
     * In nhiều đơn thành một file. Đặt trước `:id/print` không quan trọng vì khác method,
     * nhưng để cạnh nhau cho dễ đọc.
     */
    @Post('print-batch')
    @RequirePermissions(PERMISSIONS.sales.view)
    async printBatch(@Body() dto: PrintSalesOrdersDto, @Req() req: Request, @Res() res: Response) {
        const ids = await this.print$.batchOrderIds(dto)
        // In giấy: ghi lần in, đơn đã in / đã gửi khách phải có lý do in lại (Theo dõi chứng từ).
        const { buffer } = await this.documentCheck.paperPrint(
            ids.map((orderId) => ({ sourceType: 'SALES_ORDER' as const, sourceKey: orderId })),
            { userId: sessionUserId(req), reason: dto.reason, note: dto.note },
            async (decorate) => ({ buffer: await this.print$.renderOrdersPdf(ids, dto.templateId, decorate) }),
        )
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename="don-dat-hang-${ids.length}.pdf"`)
        res.end(buffer)
    }

    /** Đơn đặt hàng để gửi khách ký: mẫu chọn theo loại đơn và cách xuất hóa đơn. */
    @Get(':id/print')
    @RequirePermissions(PERMISSIONS.sales.view)
    async print(
        @Param('id', ParseUUIDPipe) id: string,
        @Query('templateId') templateId: string | undefined,
        @Query('reason') reason: string | undefined,
        @Query('note') note: string | undefined,
        @Req() req: Request,
        @Res() res: Response,
    ) {
        if (reason && !REPRINT_REASON_KEYS.includes(reason as ReprintReason)) {
            throw new BadRequestException({ code: 'PRINT_REASON_INVALID', message: 'Lý do in lại không hợp lệ.' })
        }
        const { buffer, orderNo } = await this.documentCheck.paperPrint(
            [{ sourceType: 'SALES_ORDER', sourceKey: id }],
            { userId: sessionUserId(req), reason: (reason as ReprintReason) || undefined, note: note?.slice(0, 500) },
            (decorate) => this.print$.renderPdf(id, templateId || null, decorate),
        )
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename="${orderNo}.pdf"`)
        res.end(buffer)
    }

    @Post(':id/submit')
    @RequirePermissions(PERMISSIONS.sales.submit)
    submit(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.workflow.submit(id, actorFrom(req))
    }

    /** Retry the hold for an order parked at AWAITING_STOCK/PARTIALLY_RESERVED. */
    @Post(':id/reserve')
    @RequirePermissions(PERMISSIONS.sales.submit, PERMISSIONS.sales.update)
    reserve(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.workflow.retryReserve(id, actorFrom(req))
    }

    @Post(':id/recall')
    @RequirePermissions(PERMISSIONS.sales.recall)
    recall(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.workflow.recall(id, actorFrom(req))
    }

    @Post(':id/cancel')
    @RequirePermissions(PERMISSIONS.sales.cancel)
    cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelSalesOrderDto, @Req() req: Request) {
        return this.workflow.cancel(id, dto.reason, actorFrom(req))
    }

    // ===== Legacy DAY_TRADE endpoints (buy-to-order flow) =====

    @Post('from-purchase-order/:purchaseOrderId')
    @RequirePermissions(PERMISSIONS.sales.create)
    createFromPurchaseOrder(
        @Param('purchaseOrderId') _purchaseOrderId: string,
        @Body() _dto: CreateSalesOrderFromPurchaseDto,
    ) {
        // Kept only to return a clear error to older frontend builds. DAY_TRADE now
        // always starts from an approved sales order, then purchasing creates linked POs.
        throw new BadRequestException({
            code: 'DAY_TRADE_SALES_FIRST_REQUIRED',
            message: 'Đơn đối ứng phải tạo và duyệt đơn bán trước, sau đó tạo đơn mua từ danh sách chờ mua.',
        })
    }

    @Post(':id/attach/:purchaseOrderId')
    @RequirePermissions(PERMISSIONS.sales.update)
    attachPurchaseOrder(
        @Param('id', ParseUUIDPipe) id: string,
        @Param('purchaseOrderId') purchaseOrderId: string,
    ) {
        return this.service.attachPurchaseOrder(id, purchaseOrderId)
    }

    @Delete('link/:purchaseOrderId')
    @RequirePermissions(PERMISSIONS.sales.update)
    unlinkPurchaseOrder(@Param('purchaseOrderId') purchaseOrderId: string) {
        return this.service.unlinkPurchaseOrder(purchaseOrderId)
    }
}
