import { BadRequestException, Body, Controller, ForbiddenException, Get, NotFoundException, Param, Patch, Post, Query, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { IsIn } from 'class-validator'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { COMMERCIAL_LOT_FLOW_CODE } from './flows/commercial-lot.flow'
import { COMMERCIAL_RETAIL_FLOW_CODE } from './flows/commercial-retail.flow'
import { TERM_PURCHASE_FLOW_CODE } from './flows/term-purchase.flow'
import { WorkflowAccessService } from './workflow-access.service'
import { parseVnDate, type PeriodKind } from './workflow-period'
import { WorkflowQueryService } from './workflow-query.service'
import { WorkflowSyncService } from './workflow-sync.service'
import type { WorkflowDepartmentKey } from './workflow.types'

class UpdateTaskStatusDto {
    @IsIn(['OPEN', 'IN_PROGRESS'])
    status!: 'OPEN' | 'IN_PROGRESS'
}

const PERIODS: PeriodKind[] = ['day', 'week', 'month']
const FOCUSES = ['late', 'carried', 'projected'] as const

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('workflow')
export class WorkflowController {
    constructor(
        private readonly access: WorkflowAccessService,
        private readonly query: WorkflowQueryService,
        private readonly sync: WorkflowSyncService,
        private readonly prisma: PrismaService,
    ) {}

    private actor(req: Request) {
        const session = (req as any).session?.auth as { userId?: string; permissions?: string[] } | undefined
        const userId = ((req as any).user?.id as string | undefined) ?? session?.userId
        if (!userId) throw new ForbiddenException('Phiên đăng nhập không hợp lệ')
        return { userId, permissions: session?.permissions ?? [] }
    }

    private async departments(req: Request, only?: string) {
        const { userId, permissions } = this.actor(req)
        const all = await this.access.departmentsOf(userId, permissions)
        if (!only) return all
        const picked = only.split(',').filter((d) => all.includes(d as WorkflowDepartmentKey)) as WorkflowDepartmentKey[]
        return picked.length ? picked : all
    }

    private period(kind?: string): PeriodKind {
        if (!kind) return 'week'
        if (!PERIODS.includes(kind as PeriodKind)) throw new BadRequestException('Kỳ phải là day, week hoặc month')
        return kind as PeriodKind
    }

    /** Việc của tôi: các phòng mình phụ trách + việc ở phòng khác mà phòng mình đang chờ. */
    @Get('my-tasks')
    async myTasks(
        @Req() req: Request,
        @Query('period') period?: string,
        @Query('date') date?: string,
        @Query('departments') departments?: string,
        /** Số dòng mỗi khối, dạng "PURCHASE:40,BANKING:20"; không có thì mỗi khối 20 dòng. */
        @Query('limits') limits?: string,
        /** Các khối bật hiện việc đã xong, dạng "PURCHASE,BANKING". */
        @Query('withDone') withDone?: string,
        @Query('flow') flow?: string,
        @Query('focus') focus?: string,
        @Query('q') q?: string,
    ) {
        const deps = await this.departments(req, departments)
        const limitMap: Record<string, number> = {}
        for (const part of (limits ?? '').split(',')) {
            const [dep, n] = part.split(':')
            if (dep && Number(n) > 0) limitMap[dep] = Math.floor(Number(n))
        }
        return this.query.myTasks(deps, this.period(period), parseVnDate(date, new Date()), {
            limits: limitMap,
            withDone: withDone ? withDone.split(',').filter(Boolean) : [],
            flow: flow || undefined,
            focus: FOCUSES.includes(focus as (typeof FOCUSES)[number]) ? (focus as (typeof FOCUSES)[number]) : undefined,
            q: q?.slice(0, 100) || undefined,
        })
    }

    @Get('performance')
    async performance(@Req() req: Request, @Query('period') period?: string, @Query('date') date?: string, @Query('departments') departments?: string) {
        const deps = await this.departments(req, departments)
        return this.query.performance(deps, this.period(period), parseVnDate(date, new Date()))
    }

    /** Tổng quan một phòng. Không truyền phòng thì lấy phòng đầu tiên mình thuộc. */
    @Get('overview')
    async overview(@Req() req: Request, @Query('department') department?: string) {
        const deps = await this.departments(req)
        const dep = (department && deps.includes(department as WorkflowDepartmentKey) ? department : deps[0]) as WorkflowDepartmentKey | undefined
        if (!dep) throw new ForbiddenException('Tài khoản chưa thuộc phòng nào có việc theo luồng')
        return this.query.overview(dep)
    }

    @Get('badges')
    async badges(@Req() req: Request) {
        return this.query.badges(await this.departments(req))
    }

    /** Hồ sơ: 4 nhánh song song, việc đang mở, nhật ký. Tính lại trước khi trả để luôn mới. */
    @Get('cases/:flowCode/:caseId')
    async caseDetail(@Param('flowCode') flowCode: string, @Param('caseId') caseId: string) {
        if (flowCode === TERM_PURCHASE_FLOW_CODE) await this.sync.syncTermOrder(caseId)
        if (flowCode === COMMERCIAL_LOT_FLOW_CODE) await this.sync.syncCommercialLot(caseId)
        if (flowCode === COMMERCIAL_RETAIL_FLOW_CODE) await this.sync.syncCommercialRetail(caseId)
        return this.query.caseDetail(flowCode, caseId)
    }

    /** Đánh dấu đang làm / chưa làm. Việc xong thì tự đóng theo chứng từ, không bấm tay. */
    @Patch('tasks/:id/status')
    async updateStatus(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTaskStatusDto) {
        const { userId } = this.actor(req)
        const task = await this.prisma.workflowTask.findUnique({ where: { id } })
        if (!task) throw new NotFoundException('Không tìm thấy việc')
        const deps = await this.departments(req)
        if (!deps.includes(task.departmentKey as WorkflowDepartmentKey)) throw new ForbiddenException('Việc này không thuộc phòng của bạn')
        if (task.status !== 'OPEN' && task.status !== 'IN_PROGRESS') throw new BadRequestException('Việc đã xong hoặc đã hủy')
        if (task.status === dto.status) return task
        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.workflowTask.update({
                where: { id },
                data: { status: dto.status, startedAt: dto.status === 'IN_PROGRESS' ? new Date() : null },
            })
            await tx.workflowTaskEvent.create({ data: { taskId: id, type: dto.status === 'IN_PROGRESS' ? 'STARTED' : 'PAUSED', actorUserId: userId } })
            return updated
        })
    }

    /** Soát lại toàn bộ (dùng sau khi triển khai lần đầu để tạo việc cho hồ sơ cũ). */
    @Post('sync')
    @RequirePermissions(PERMISSIONS.system.rbacAdmin)
    syncAll() {
        return this.sync.syncAllOpen()
    }
}
