import { Injectable, Logger, Module, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import type { Worker } from 'bullmq'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { BackupsCoreModule } from './backups.module'
import { BackupsService } from './backups.service'
import { BACKUP_QUEUE } from './backup.types'

@Injectable()
class BackupWorker implements OnApplicationBootstrap, OnModuleDestroy {
    private worker?: Worker
    private readonly logger = new Logger(BackupWorker.name)
    constructor(private readonly queues: QueueFactory, private readonly service: BackupsService) {}

    async onApplicationBootstrap() {
        await this.queues.getQueue(BACKUP_QUEUE).setGlobalConcurrency(1)
        this.worker = this.queues.createWorker<{ id?: string; scheduled?: boolean }>(BACKUP_QUEUE, async job => {
            if (job.data.scheduled) {
                const policy = await this.service.policy()
                if (policy.enabled) await this.service.create({ scope: policy.scope }, undefined, true)
            } else if (job.data.id) await this.service.process(job.data.id)
        }, { concurrency: 1 })
        this.worker.on('failed', job => {
            if (job?.data.id) void this.service.markFailed(job.data.id).catch(() => this.logger.error('Không cập nhật được trạng thái sao lưu.'))
        })
        this.worker.on('error', () => this.logger.error('Kết nối worker sao lưu bị gián đoạn.'))
    }

    async onModuleDestroy() { await this.worker?.close() }
}

@Module({ imports: [BackupsCoreModule], providers: [BackupWorker] })
export class BackupsWorkerModule {}
