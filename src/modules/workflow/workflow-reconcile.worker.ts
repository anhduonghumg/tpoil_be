import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { WorkflowSyncService } from './workflow-sync.service'

const EVERY = 5 * 60_000

/**
 * Chạy trong tiến trình worker: soát lại việc của mọi hồ sơ đang mở mỗi 5 phút.
 * Lần chạy đầu khi khởi động cũng tạo việc cho hồ sơ cũ (dữ liệu có trước hộp việc).
 */
@Injectable()
export class WorkflowReconcileWorker implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(WorkflowReconcileWorker.name)
    private timer?: NodeJS.Timeout
    private running = false

    constructor(private readonly sync: WorkflowSyncService) {}

    onModuleInit() {
        if (process.env.APP_TYPE !== 'worker') return
        this.timer = setInterval(() => void this.run(), EVERY)
        void this.run()
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer)
    }

    private async run() {
        if (this.running) return
        this.running = true
        try {
            const { total, ok } = await this.sync.syncAllOpen()
            if (total !== ok) this.logger.warn(`Soát việc: ${ok}/${total} hồ sơ đồng bộ được`)
        } catch (e) {
            this.logger.error(`Soát việc lỗi: ${String(e)}`)
        } finally {
            this.running = false
        }
    }
}
