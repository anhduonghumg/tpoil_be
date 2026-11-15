import { Module } from '@nestjs/common'
import { APP_INTERCEPTOR } from '@nestjs/core'
import { WorkflowAccessService } from './workflow-access.service'
import { WorkflowQueryService } from './workflow-query.service'
import { WorkflowSyncInterceptor } from './workflow-sync.interceptor'
import { WorkflowSyncService } from './workflow-sync.service'
import { WorkflowController } from './workflow.controller'

/** Hộp việc theo luồng cho web app: API + tính lại việc ngay sau thao tác. */
@Module({
    controllers: [WorkflowController],
    providers: [
        WorkflowSyncService,
        WorkflowQueryService,
        WorkflowAccessService,
        { provide: APP_INTERCEPTOR, useClass: WorkflowSyncInterceptor },
    ],
    exports: [WorkflowSyncService],
})
export class WorkflowModule {}
