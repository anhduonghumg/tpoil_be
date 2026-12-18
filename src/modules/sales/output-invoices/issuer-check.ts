import { BadRequestException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import { Prisma, SalesInvoiceStatus } from '@prisma/client'
import type { Worker } from 'bullmq'
import type Redis from 'ioredis'
import { MisaClientService } from 'src/infra/misa/misa-client.service'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { QUEUE_CONN } from 'src/infra/queue/queue.tokens'
import { RedisSerialExecutor } from 'src/infra/queue/redis-serial-executor'
import { checkDates } from 'src/modules/purchases/input-invoices/misa-input'
import { issuerRow, parseInvoiceXml } from './issuer-xml'
import { matchIssuer, rematchIssuer } from './output-match'

/**
 * Đối chiếu hóa đơn bán buôn qua meInvoice Phát hành: tải XML từng hóa đơn hệ thống đã xuất
 * (theo mã giao dịch MISA) rồi so với hóa đơn trong hệ thống. Không dùng MISA Bot nên không
 * tốn lượt Bot; hóa đơn bán lẻ xuất ở iGas không có trong hệ thống nên tự nhiên không bị lấy.
 */
const queue = 'output-issuer'
const LAST = 'output-issuer:last'
const failKey = (id: string) => 'output-issuer:fail:' + id
/** Mỗi lượt tự động xem tối đa bấy nhiêu hóa đơn; còn lại để lượt sau. */
const BATCH = 100
/** Chờ MISA ký số / CQT cấp mã xong mới tải. */
const SETTLE_MS = 10 * 60_000
const GAP_MS = 600

export type IssuerJob = { actor: string | null; from?: string; to?: string }
export type IssuerSummary = {
    at: string
    actor: string | null
    environment: string
    from: string | null
    to: string | null
    checked: number
    matched: number
    mismatch: number
    failed: number
    errors: { invoice: string; error: string }[]
    skipped?: string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

@Injectable()
export class IssuerCheck {
    private readonly logger = new Logger(IssuerCheck.name)
    constructor(
        private db: PrismaService,
        private misa: MisaClientService,
        private queues: QueueFactory,
        private serial: RedisSerialExecutor,
        @Inject(QUEUE_CONN) private redis: Redis,
    ) {}

    /** Hóa đơn hệ thống thuộc phạm vi đối chiếu ở cấu hình MISA đang dùng. */
    async eligible(): Promise<Prisma.SalesInvoiceWhereInput> {
        const ctx = await this.misa.publicationContext()
        return {
            misaEnvironment: ctx.misaEnvironment,
            misaMock: false,
            misaTransactionId: { not: null },
            status: { in: [SalesInvoiceStatus.ISSUED, SalesInvoiceStatus.REPLACED] },
            issuedAt: { not: null, lt: new Date(Date.now() - SETTLE_MS) },
        }
    }

    async status() {
        const cfg = await this.misa.config()
        const where = await this.eligible()
        const [pending, raw, running] = await Promise.all([
            this.db.salesInvoice.count({ where: { ...where, cqt: null } }),
            this.redis.get(LAST),
            this.queues
                .getQueue(queue)
                .getJobCounts('active', 'waiting', 'delayed')
                .then((c) => (c.active ?? 0) + (c.waiting ?? 0) + (c.delayed ?? 0) > 0)
                .catch(() => false),
        ])
        return {
            environment: cfg.environment,
            mock: cfg.mock,
            automatic: cfg.environment === 'PRODUCTION' && !cfg.mock,
            pending,
            running,
            last: raw ? (JSON.parse(raw) as IssuerSummary) : null,
        }
    }

    async enqueue(job: IssuerJob) {
        if (!!job.from !== !!job.to) throw new BadRequestException('Cần chọn đủ hai ngày.')
        if (job.from && job.to) checkDates(job.from, job.to)
        const cfg = await this.misa.config()
        if (cfg.mock) throw new BadRequestException('Cấu hình MISA đang ở chế độ giả lập, không có hóa đơn thật để đối chiếu.')
        const q = this.queues.getQueue(queue)
        const busy = await q.getJobCounts('active', 'waiting', 'delayed')
        if ((busy.active ?? 0) + (busy.waiting ?? 0) + (busy.delayed ?? 0) > 0) return { queued: false }
        const id = job.actor ? `manual-${Date.now()}` : `auto-${Math.floor(Date.now() / 1800_000)}`
        await q.add('check', job, { jobId: id, attempts: 1, removeOnComplete: 50, removeOnFail: 50 })
        return { queued: true }
    }

    async process(job: IssuerJob) {
        return this.serial.run('output-issuer', 0, () => this.run(job))
    }

    private async run(job: IssuerJob): Promise<IssuerSummary> {
        const cfg = await this.misa.config()
        const summary: IssuerSummary = {
            at: new Date().toISOString(),
            actor: job.actor,
            environment: cfg.environment,
            from: job.from ?? null,
            to: job.to ?? null,
            checked: 0,
            matched: 0,
            mismatch: 0,
            failed: 0,
            errors: [],
        }
        if (cfg.mock) {
            summary.skipped = 'Cấu hình MISA đang giả lập.'
            await this.redis.set(LAST, JSON.stringify(summary))
            return summary
        }
        const where = await this.eligible()
        // Theo ngày: xem lại cả hóa đơn đã đối chiếu (VD vừa điều chỉnh trên MISA). Tự động: chỉ hóa đơn chưa có bản.
        const list = await this.db.salesInvoice.findMany({
            where:
                job.from && job.to
                    ? { ...where, invoiceDate: { gte: new Date(job.from), lte: new Date(job.to) } }
                    : { ...where, cqt: null },
            select: { id: true, misaTransactionId: true, misaInvoiceNo: true, invoiceNoInternal: true, cqt: { select: { source: true } } },
            orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
            take: job.from && job.to ? 1000 : BATCH * 3,
        })
        let streak = 0
        for (const si of list) {
            if (summary.checked + summary.failed >= (job.from && job.to ? 1000 : BATCH)) break
            if (si.cqt && si.cqt.source !== 'ISSUER') continue
            // Hóa đơn tải lỗi gần đây: lượt tự động bỏ qua 6 giờ để không gọi lặp.
            if (!job.from && (await this.redis.exists(failKey(si.id)))) continue
            const label = si.misaInvoiceNo || si.invoiceNoInternal
            try {
                const result = await this.checkOne({ id: si.id, misaTransactionId: si.misaTransactionId! }, cfg.taxCode)
                summary.checked++
                if (result.match === 'MATCHED') summary.matched++
                else summary.mismatch++
                streak = 0
            } catch (e) {
                summary.failed++
                streak++
                const error = e instanceof Error ? e.message : String(e)
                if (summary.errors.length < 20) summary.errors.push({ invoice: label, error })
                await this.redis.set(failKey(si.id), error.slice(0, 300), 'EX', 6 * 3600)
                // Lỗi liền nhau: dừng để không dồn yêu cầu lỗi lên MISA.
                if (streak >= 5) {
                    summary.skipped = 'Dừng sớm vì MISA lỗi liên tiếp.'
                    break
                }
            }
            await sleep(GAP_MS)
        }
        await rematchIssuer(this.db)
        await this.redis.set(LAST, JSON.stringify(summary))
        return summary
    }

    /** Tải XML một hóa đơn, ghi bản đối chiếu và khớp ngay. */
    async checkOne(si: { id: string; misaTransactionId: string }, sellerTax: string) {
        const file = await this.misa.download(si.misaTransactionId, 'Xml')
        if (!file) throw new Error('MISA không trả file XML.')
        const parsed = parseInvoiceXml(file.content.toString('utf8'))
        const data = issuerRow(si, sellerTax, parsed)
        return this.db.$transaction(async (tx) => {
            const row = await tx.outputInvoice.upsert({ where: { salesInvoiceId: si.id }, create: data, update: data })
            return matchIssuer(tx, row)
        })
    }
}

@Injectable()
export class IssuerWorker implements OnModuleInit, OnModuleDestroy {
    private worker: Worker
    constructor(
        private queues: QueueFactory,
        private check: IssuerCheck,
    ) {}
    onModuleInit() {
        this.worker = this.queues.createWorker<IssuerJob>(queue, (job) => this.check.process(job.data), { concurrency: 1 })
    }
    async onModuleDestroy() {
        await this.worker?.close()
    }
}

@Injectable()
export class IssuerScheduler {
    constructor(
        private check: IssuerCheck,
        private misa: MisaClientService,
    ) {}
    /** Tự động chỉ với cấu hình thật (PRODUCTION, không giả lập). */
    @Cron('0 5,35 * * * *')
    async schedule() {
        try {
            const cfg = await this.misa.config()
            if (cfg.environment !== 'PRODUCTION' || cfg.mock) return
            await this.check.enqueue({ actor: null })
        } catch (e) {
            Logger.warn('Không thể xếp lịch đối chiếu đầu ra: ' + (e instanceof Error ? e.message : e), 'IssuerScheduler')
        }
    }
}
