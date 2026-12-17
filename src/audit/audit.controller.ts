import { Controller, Get, Param, Query, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { AuditQueryService } from './audit-query.service'

/** Nhật ký hệ thống (khu Quản trị). Chỉ đọc — không có API sửa / xóa nhật ký. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.system.auditView)
@Controller('audit-logs')
export class AuditController {
    constructor(private readonly query: AuditQueryService) {}

    @Get()
    list(
        @Query('from') from?: string,
        @Query('to') to?: string,
        @Query('userId') userId?: string,
        @Query('entityType') entityType?: string,
        @Query('entityId') entityId?: string,
        @Query('action') action?: string,
        @Query('sensitive') sensitive?: string,
        @Query('q') q?: string,
        @Query('page') page?: string,
        @Query('pageSize') pageSize?: string,
    ) {
        return this.query.list({
            from,
            to,
            userId: userId || undefined,
            entityType: entityType || undefined,
            entityId: entityId || undefined,
            action: action || undefined,
            sensitive: sensitive === '1' || sensitive === 'true',
            q: q?.slice(0, 100),
            page: Number(page) || 1,
            pageSize: Number(pageSize) || 30,
        })
    }

    @Get('meta')
    meta() {
        return this.query.meta()
    }

    @Get('sensitive-count')
    async sensitiveCount() {
        return { count: await this.query.sensitiveCount(7), days: 7 }
    }

    @Get(':id')
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.query.detail(id)
    }
}
