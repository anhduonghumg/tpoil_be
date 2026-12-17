import { Controller, Get, Param, Query, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { WorkflowAccessService } from 'src/modules/workflow/workflow-access.service'
import { CommercialRetailService } from './commercial-retail.service'
import { ListCommercialRetailQueryDto } from './dto/commercial-retail.dto'

@UseGuards(LoggedInGuard)
@Controller('commercial-retail-purchases')
export class CommercialRetailController {
    constructor(
        private readonly service: CommercialRetailService,
        private readonly workflowAccess: WorkflowAccessService,
    ) {}

    /** Tab "Cần xử lý" lọc theo phòng của người đang xem (cùng cách tính với Việc của tôi). */
    @Get()
    async list(@Query() query: ListCommercialRetailQueryDto, @Req() req: Request) {
        const session = (req as any).session?.auth as { userId?: string; permissions?: string[] } | undefined
        const userId = ((req as any).user?.id as string | undefined) ?? session?.userId
        const departments = userId ? await this.workflowAccess.departmentsOf(userId, session?.permissions ?? []) : []
        return this.service.list(query, departments)
    }

    @Get(':id')
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.detail(id)
    }
}
