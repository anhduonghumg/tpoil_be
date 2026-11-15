import { Module } from '@nestjs/common'
import { WorkflowReconcileWorker } from './workflow-reconcile.worker'
import { WorkflowSyncService } from './workflow-sync.service'

/** Hộp việc cho tiến trình worker: vòng soát định kỳ. */
@Module({
    providers: [WorkflowSyncService, WorkflowReconcileWorker],
})
export class WorkflowWorkerModule {}
