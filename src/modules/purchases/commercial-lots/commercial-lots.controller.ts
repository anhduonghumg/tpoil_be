import { Body, Controller, Get, Param, Post, Query, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { WorkflowAccessService } from 'src/modules/workflow/workflow-access.service'
import { CommercialLotsService } from './commercial-lots.service'
import {
    CreateCommercialLotWithdrawalDto,
    ListCommercialLotsQueryDto,
    ListLotWithdrawalsQueryDto,
} from './dto/commercial-lot.dto'

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('commercial-lot-purchases')
export class CommercialLotsController {
    constructor(
        private readonly service: CommercialLotsService,
        private readonly workflowAccess: WorkflowAccessService,
    ) {}

    /** Tab "Cần xử lý" lọc theo phòng của người đang xem (cùng cách tính với Việc của tôi). */
    @Get()
    async list(@Query() query: ListCommercialLotsQueryDto, @Req() req: Request) {
        const session = (req as any).session?.auth as { userId?: string; permissions?: string[] } | undefined
        const userId = ((req as any).user?.id as string | undefined) ?? session?.userId
        const departments = userId ? await this.workflowAccess.departmentsOf(userId, session?.permissions ?? []) : []
        return this.service.list(query, departments)
    }

    @Get('withdrawals')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    listWithdrawals(@Query() query: ListLotWithdrawalsQueryDto) {
        return this.service.listWithdrawals(query)
    }

    @Get(':id')
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.detail(id)
    }

    @Post(':id/withdrawals')
    createWithdrawal(
        @Param('id', ParseUUIDPipe) id: string,
        @Body() dto: CreateCommercialLotWithdrawalDto,
        @Req() req: Request,
    ) {
        return this.service.createWithdrawal(id, dto, (req as any).user?.id)
    }

    @Post(':id/withdrawals/:withdrawalId/confirm')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    confirmWithdrawal(
        @Param('id', ParseUUIDPipe) id: string,
        @Param('withdrawalId') withdrawalId: string,
        @Req() req: Request,
    ) {
        return this.service.confirmWithdrawal(id, withdrawalId, (req as any).user?.id)
    }

    @Post(':id/withdrawals/:withdrawalId/cancel')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    cancelWithdrawal(
        @Param('id', ParseUUIDPipe) id: string,
        @Param('withdrawalId') withdrawalId: string,
        @Req() req: Request,
    ) {
        return this.service.cancelWithdrawal(id, withdrawalId, (req as any).user?.id)
    }
}
