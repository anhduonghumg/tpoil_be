import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { Worker } from 'bullmq'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { DocumentSigningService, SIGNING_QUEUE, SigningJob } from './document-signing.service'
import { DRIVE_SYNC_QUEUE, SigningStorageService } from './signing-storage.service'

/** Ký song song bao nhiêu chứng từ một lúc (mỗi cái chờ EasySign ký + kiểm tra ~2–3 giây). */
const SIGN_CONCURRENCY = 3
const RESYNC_EVERY_MS = 5 * 60_000

/**
 * Worker của module ký số (chỉ chạy ở tiến trình APP_TYPE=worker):
 * - ký nền các chứng từ đã chọn ở Danh sách chờ ký (song song vài cái);
 * - đẩy bản sao lên Google Drive (lần lượt, giới hạn tốc độ, lỗi thì hàng đợi tự thử lại);
 * - quét định kỳ bản đã ký mà chưa lên Drive (VD Redis mất việc) để xếp lại.
 */
@Injectable()
export class SigningWorker implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(SigningWorker.name)
    private workers: Worker[] = []
    private timer?: NodeJS.Timeout

    constructor(
        private readonly queues: QueueFactory,
        private readonly signing: DocumentSigningService,
        private readonly storage: SigningStorageService,
    ) {}

    onApplicationBootstrap() {
        if (process.env.APP_TYPE !== 'worker') return
        const signer = this.queues.createWorker<SigningJob>(SIGNING_QUEUE, (job) => this.signing.processJob(job.data), { concurrency: SIGN_CONCURRENCY })
        // Drive giới hạn tốc độ ghi của tài khoản dịch vụ: đẩy từng file, tối đa 3 file/giây.
        const drive = this.queues.createWorker<{ id: string }>(DRIVE_SYNC_QUEUE, (job) => this.storage.syncToDrive(job.data.id), {
            concurrency: 1,
            limiter: { max: 3, duration: 1000 },
        })
        drive.on('failed', (job, error) => this.logger.warn(`Đẩy Drive ${job?.data.id} lỗi (lần ${job?.attemptsMade}): ${error.message}`))
        signer.on('failed', (job, error) => this.logger.error(`Ký ${job?.data.id} dừng: ${error.message}`))
        this.workers = [signer, drive]

        const resync = async () => {
            try {
                for (const id of await this.storage.pendingDriveSync()) await this.storage.queueDriveSync(id)
            } catch (error) {
                this.logger.warn(`Chưa quét được bản ký chờ lên Drive: ${String(error)}`)
            }
        }
        this.timer = setInterval(() => void resync(), RESYNC_EVERY_MS)
        this.timer.unref()
        void resync()
        this.logger.log(`Worker sẵn sàng: ${SIGNING_QUEUE}, ${DRIVE_SYNC_QUEUE}`)
    }

    async onModuleDestroy() {
        if (this.timer) clearInterval(this.timer)
        await Promise.all(this.workers.map((w) => w.close()))
    }
}
