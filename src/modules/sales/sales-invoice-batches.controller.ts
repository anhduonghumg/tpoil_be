import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common'
import type { Request } from 'express'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesInvoiceBatchesService } from './sales-invoice-batches.service'
import { CreateInvoiceBatchDto } from './dto/sales-invoice.dto'
import { ScopedActor } from './sales-warehouse-scope.service'

function actor(req: Request): ScopedActor {
    const auth = (req.session as any)?.auth
    return { userId: auth?.userId ?? null, permissions: auth?.permissions ?? [], scopes: auth?.scopes ?? [] }
}

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-invoice-batches')
export class SalesInvoiceBatchesController {
    constructor(private readonly service: SalesInvoiceBatchesService) {}
    @Get()
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue, PERMISSIONS.sales.invoiceView)
    list(@Req() req: Request) { return this.service.list(actor(req)) }

    @Post()
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    create(@Body() dto: CreateInvoiceBatchDto, @Req() req: Request) { return this.service.create(dto, actor(req)) }

    @Get(':id')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue, PERMISSIONS.sales.invoiceView)
    detail(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) { return this.service.detail(id, actor(req)) }

    @Post(':id/stop')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    stop(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) { return this.service.stop(id, actor(req)) }

    @Post(':id/retry')
    @RequirePermissions(PERMISSIONS.sales.invoiceIssue)
    retry(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) { return this.service.retry(id, actor(req)) }
}
