import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common'
import type { Request, Response } from 'express'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { BackupsService } from './backups.service'
import { BackupPolicyDto, BackupQueryDto, CreateBackupDto } from './backup.dto'

@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.system.rbacAdmin)
@Controller('system/backups')
export class BackupsController {
    constructor(private readonly service: BackupsService) {}

    private actor(req: Request) { return (req.session as any).auth.userId as string }

    @Get('summary')
    summary() { return this.service.summary() }

    @Get()
    list(@Query() query: BackupQueryDto) { return this.service.list(query) }

    @Put('policy')
    policy(@Body() dto: BackupPolicyDto, @Req() req: Request) { return this.service.updatePolicy(dto, this.actor(req)) }

    @Post()
    create(@Body() dto: CreateBackupDto, @Req() req: Request) { return this.service.create(dto, this.actor(req)) }

    @Post(':id/verify')
    verify(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) { return this.service.verify(id, this.actor(req)) }

    @Get(':id/download')
    async download(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request, @Res() res: Response) {
        const file = await this.service.download(id, this.actor(req))
        res.setHeader('Cache-Control', 'private, no-store')
        res.download(file.path, file.name)
    }

    @Delete(':id')
    remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) { return this.service.remove(id, this.actor(req)) }
}
