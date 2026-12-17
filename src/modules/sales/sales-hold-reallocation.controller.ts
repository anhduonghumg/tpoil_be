import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesHoldReallocationService } from './sales-hold-reallocation.service'
import type { SalesActor } from './sales-order-workflow.service'
import {
    HoldDonorQueryDto,
    HoldReallocationSummaryQueryDto,
    ListHoldReallocationsQueryDto,
    DecideOversellDto,
    RequestOversellDto,
    SetHoldReallocationPlansDto,
} from './dto/sales-hold-reallocation.dto'

function actorFrom(req: Request): SalesActor {
    const auth = (req.session as any)?.auth
    return { userId: auth?.userId ?? (req as any).user?.id ?? null, permissions: auth?.permissions ?? [] }
}

/** Phân bổ lại hàng giữ: bán hàng đang giữ cho đơn khác khi chưa xuất kho, chưa hóa đơn. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-hold-reallocations')
export class SalesHoldReallocationController {
    constructor(private readonly service: SalesHoldReallocationService) {}

    /** Danh sách phiếu — mặc định là các phiếu đang chờ bù. */
    @Get()
    @RequirePermissions(PERMISSIONS.sales.view)
    list(@Query() query: ListHoldReallocationsQueryDto) {
        return this.service.list(query)
    }

    /** Tổng hợp bán vượt theo kho × mặt hàng của một tháng (YYYY-MM). */
    @Get('summary')
    @RequirePermissions(PERMISSIONS.sales.view)
    summary(@Query() query: HoldReallocationSummaryQueryDto) {
        return this.service.summary(query.month)
    }

    /** Sale xin bán vượt cho đơn đang thiếu hàng — gửi quản lý Sale duyệt. */
    @Post('orders/:orderId/oversell-request')
    @RequirePermissions(PERMISSIONS.sales.view)
    requestOversell(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: RequestOversellDto, @Req() req: Request) {
        return this.service.requestOversell(orderId, dto.note, actorFrom(req))
    }

    /** Quản lý Sale cho phép / không cho phép bán vượt. */
    @Post('orders/:orderId/oversell-decision')
    @RequirePermissions(PERMISSIONS.sales.oversell)
    decideOversell(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: DecideOversellDto, @Req() req: Request) {
        return this.service.decideOversell(orderId, dto.approve, dto.note, actorFrom(req))
    }

    /** Các đơn lô khách chưa rút có thể mượn hàng cho một dòng đơn (đơn đã được cho phép bán vượt). */
    @Get('donors')
    @RequirePermissions(PERMISSIONS.sales.view)
    donors(@Query() query: HoldDonorQueryDto, @Req() req: Request) {
        return this.service.donorOptions(query.salesOrderLineId, actorFrom(req))
    }

    /** Sale chọn mượn hàng khách gửi (sau khi được cho phép); hàng chuyển sang đơn này khi đơn duyệt xong. */
    @Put('lines/:lineId/plans')
    @RequirePermissions(PERMISSIONS.sales.view)
    setPlans(@Param('lineId') lineId: string, @Body() dto: SetHoldReallocationPlansDto, @Req() req: Request) {
        return this.service.setPlans(lineId, dto.plans, actorFrom(req), dto.note)
    }

    @Get(':id')
    @RequirePermissions(PERMISSIONS.sales.view)
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.detail(id)
    }

    /** Bù tay: thử giữ lại ngay bằng tồn tự do hiện có cho đơn bị lấy. */
    @Post(':id/backfill')
    @RequirePermissions(
        PERMISSIONS.sales.approveOrder,
        PERMISSIONS.sales.approvePrice,
        PERMISSIONS.sales.approveCredit,
        PERMISSIONS.sales.approveException,
        PERMISSIONS.sales.deliveryConfirm,
    )
    backfill(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.backfillNow(id, actorFrom(req))
    }
}
