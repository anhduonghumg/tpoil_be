import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { Worker } from 'bullmq'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { INVOICE_BATCH_QUEUE, SalesInvoiceBatchesService } from './sales-invoice-batches.service'

@Injectable()
export class SalesInvoicesWorker implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(SalesInvoicesWorker.name)
    private worker?: Worker
    private timer?: NodeJS.Timeout
    private recovering = false
    constructor(private readonly queues: QueueFactory, private readonly batches: SalesInvoiceBatchesService) {}
    async onApplicationBootstrap() {
        if (process.env.APP_TYPE !== 'worker') return
        await this.queues.getQueue(INVOICE_BATCH_QUEUE).setGlobalConcurrency(1)
        this.worker = this.queues.createWorker(INVOICE_BATCH_QUEUE, job => this.batches.process(job.data.runId, job.data.payloadRef.generation), { concurrency: 1 })
        this.worker.on('failed', (job, error) => {
            this.logger.error(`Đợt ${job?.data.runId}: ${error.message}`)
            if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) void this.batches.infrastructureFailed(job.data.runId, job.data.payloadRef.generation, error).catch(err => this.logger.error(err))
        })
        const recover = async () => {
            if (this.recovering) return
            this.recovering = true
            try { await this.batches.recover() } catch (error) { this.logger.error('Chưa khôi phục được hàng đợi hóa đơn', error) }
            finally { this.recovering = false }
        }
        this.timer = setInterval(() => void recover(), 30_000)
        this.timer.unref()
        await recover()
        this.logger.log(`Worker sẵn sàng: ${INVOICE_BATCH_QUEUE}`)
    }
    async onModuleDestroy() { if (this.timer) clearInterval(this.timer); await this.worker?.close() }
}
