import { Controller, Get, Param, ParseUUIDPipe, Req, UseGuards } from '@nestjs/common'
import type { Request } from 'express'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { Customer360Service } from './customer-360.service'

const permissionsOf = (req: Request): string[] => (req.session as any)?.auth?.permissions ?? []

/** Khách hàng 360°: màn của giám đốc và quản lý sale nên cần quyền xem lãi/lỗ. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.sales.profitabilityView)
@Controller('customer-360')
export class Customer360Controller {
    constructor(private readonly service: Customer360Service) {}

    @Get(':id')
    detail(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.detail(id, permissionsOf(req))
    }

    @Get(':id/profit')
    profit(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.profit(id, permissionsOf(req))
    }
}
