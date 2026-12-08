import { Module } from '@nestjs/common'
import { AuditModule } from 'src/audit/audit.module'
import { QueueModule } from 'src/infra/queue/queue.module'
import { BackupsController } from './backups.controller'
import { BackupsService } from './backups.service'

@Module({ imports: [QueueModule, AuditModule], providers: [BackupsService], exports: [BackupsService] })
export class BackupsCoreModule {}

@Module({ imports: [BackupsCoreModule], controllers: [BackupsController] })
export class BackupsModule {}
