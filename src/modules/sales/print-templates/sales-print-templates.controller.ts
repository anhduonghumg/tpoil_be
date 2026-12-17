import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request, Response } from 'express'
import { sessionUserId } from 'src/modules/document-signing/signing-settings.controller'
import { DocumentCheckService } from '../document-check/document-check.service'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import {
    ListSalesPrintTemplatesQueryDto,
    PreviewSalesPrintTemplateDto,
    SalesPrintTemplateOptionsQueryDto,
    UpsertSalesPrintTemplateDto,
} from './dto/sales-print-template.dto'
import {
    CustomerLotInvoicesQueryDto,
    CustomerOrdersForPrintQueryDto,
    DebtReconciliationPrintQueryDto,
    LotDeliveryPrintQueryDto,
    OrderListPrintQueryDto,
    PrintCustomerOrdersDto,
} from './dto/sales-documents-print.dto'
import { SalesDocumentsPrintService } from './sales-documents-print.service'
import { SalesPrintTemplatesService } from './sales-print-templates.service'

/** Danh mục mẫu in chứng từ bán hàng: người dùng sửa câu chữ, gắn mẫu riêng cho khách. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-print-templates')
export class SalesPrintTemplatesController {
    constructor(private readonly service: SalesPrintTemplatesService) {}

    @Get('meta')
    @RequirePermissions(PERMISSIONS.sales.view)
    meta() {
        return this.service.meta()
    }

    /** Các mẫu in được cho một loại chứng từ của khách (mẫu sẽ dùng đứng đầu, cuối cùng là mẫu hệ thống). */
    @Get('options')
    @RequirePermissions(PERMISSIONS.sales.view)
    options(@Query() query: SalesPrintTemplateOptionsQueryDto) {
        return this.service.options(query.kind, query.customerPartyId)
    }

    @Post('preview')
    @RequirePermissions(PERMISSIONS.sales.view)
    preview(@Body() dto: PreviewSalesPrintTemplateDto) {
        return this.service.preview(dto.kind, dto)
    }

    @Get()
    @RequirePermissions(PERMISSIONS.sales.view)
    list(@Query() query: ListSalesPrintTemplatesQueryDto) {
        return this.service.list(query)
    }

    @Get(':id')
    @RequirePermissions(PERMISSIONS.sales.view)
    get(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.get(id)
    }

    @Post()
    @RequirePermissions(PERMISSIONS.sales.update)
    create(@Body() dto: UpsertSalesPrintTemplateDto) {
        return this.service.create(dto)
    }

    @Patch(':id')
    @RequirePermissions(PERMISSIONS.sales.update)
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertSalesPrintTemplateDto) {
        return this.service.update(id, dto)
    }

    @Delete(':id')
    @RequirePermissions(PERMISSIONS.sales.update)
    remove(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.remove(id)
    }
}

const sendPdf = (res: Response, buffer: Buffer, fileName: string) => {
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `inline; filename="${fileName}"`)
    res.end(buffer)
}

/** In chứng từ bán hàng từ màn khách hàng: đối chiếu công nợ, bảng kê giao nhận lô, chọn đơn để in. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-print')
export class SalesDocumentsPrintController {
    constructor(
        private readonly service: SalesDocumentsPrintService,
        private readonly documentCheck: DocumentCheckService,
    ) {}

    @Get('orders')
    @RequirePermissions(PERMISSIONS.sales.view)
    orders(@Query() query: CustomerOrdersForPrintQueryDto) {
        return this.service.customerOrders(query)
    }

    @Post('orders.pdf')
    @RequirePermissions(PERMISSIONS.sales.view)
    async ordersPdf(@Body() dto: PrintCustomerOrdersDto, @Req() req: Request, @Res() res: Response) {
        const job = await this.service.customerOrdersPrint(dto)
        // In giấy: ghi lần in, đơn đã in / đã gửi khách phải có lý do in lại (Theo dõi chứng từ).
        const { buffer, fileName } = await this.documentCheck.paperPrint(
            job.orderIds.map((orderId) => ({ sourceType: 'SALES_ORDER' as const, sourceKey: orderId })),
            { userId: sessionUserId(req), reason: dto.reason, note: dto.note },
            job.render,
        )
        sendPdf(res, buffer, fileName)
    }

    @Get('order-list.pdf')
    @RequirePermissions(PERMISSIONS.sales.view)
    async orderList(@Query() query: OrderListPrintQueryDto, @Res() res: Response) {
        const { buffer, fileName } = await this.service.orderListPdf(query)
        sendPdf(res, buffer, fileName)
    }

    @Get('lot-invoices')
    @RequirePermissions(PERMISSIONS.sales.view)
    lotInvoices(@Query() query: CustomerLotInvoicesQueryDto) {
        return this.service.lotInvoices(query.customerPartyId)
    }

    @Get('debt-reconciliation.pdf')
    @RequirePermissions(PERMISSIONS.sales.receivableView)
    async debtReconciliation(@Query() query: DebtReconciliationPrintQueryDto, @Res() res: Response) {
        const { buffer, fileName } = await this.service.debtReconciliationPdf(query)
        sendPdf(res, buffer, fileName)
    }

    @Get('lot-delivery.pdf')
    @RequirePermissions(PERMISSIONS.sales.view)
    async lotDelivery(@Query() query: LotDeliveryPrintQueryDto, @Res() res: Response) {
        const { buffer, fileName } = await this.service.lotDeliveryListPdf(query)
        sendPdf(res, buffer, fileName)
    }
}
