import { Body, Controller, Get, Param, Post, Query, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesReturnsService } from './sales-returns.service'
import { ScopedActor } from './sales-warehouse-scope.service'
import { CancelSalesReturnDto, ConfirmSalesReturnDto, ListSalesReturnsQueryDto } from './dto/sales-return.dto'

function actorFrom(req: Request): ScopedActor {
    const auth = (req.session as any)?.auth
    return {
        userId: auth?.userId ?? (req as any).user?.id ?? null,
        permissions: auth?.permissions ?? [],
        scopes: auth?.scopes ?? [],
    }
}

/**
 * Phiếu nhập hàng bán bị trả lại. Sinh từ phiếu điều chỉnh đã duyệt (không tạo tay); kho
 * nhận hàng và xác nhận, Sale hủy được khi khách đổi ý và kho chưa nhận.
 */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-returns')
export class SalesReturnsController {
    constructor(private readonly service: SalesReturnsService) {}

    /** Hàng đợi nhận hàng trả của kho; chỉ thấy các kho người dùng phụ trách. */
    @Get()
    @RequirePermissions(PERMISSIONS.sales.view, PERMISSIONS.sales.deliveryConfirm)
    list(@Query() query: ListSalesReturnsQueryDto, @Req() req: Request) {
        return this.service.list(query, actorFrom(req))
    }

    @Get(':id')
    @RequirePermissions(PERMISSIONS.sales.view, PERMISSIONS.sales.deliveryConfirm)
    detail(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.detail(id, actorFrom(req))
    }

    @Post(':id/confirm')
    @RequirePermissions(PERMISSIONS.sales.deliveryConfirm)
    confirm(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ConfirmSalesReturnDto, @Req() req: Request) {
        return this.service.confirm(id, dto, actorFrom(req))
    }

    @Post(':id/cancel')
    @RequirePermissions(PERMISSIONS.sales.update, PERMISSIONS.sales.deliveryConfirm)
    cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelSalesReturnDto, @Req() req: Request) {
        return this.service.cancel(id, dto, actorFrom(req))
    }
}
