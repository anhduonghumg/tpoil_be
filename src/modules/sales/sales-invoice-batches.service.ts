import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { BackgroundJobStatus, BackgroundJobType, Prisma } from '@prisma/client'
import { createHash, randomUUID } from 'crypto'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { BackgroundJobsService } from '../background-jobs/background-jobs.service'
import { SalesInvoicesService } from './sales-invoices.service'
import { ScopedActor } from './sales-warehouse-scope.service'
import { CreateInvoiceBatchDto, InvoiceBatchItemDto } from './dto/sales-invoice.dto'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'

export const INVOICE_BATCH_QUEUE = 'sales-invoice-issue'
export const INVOICE_BATCH_TYPE = BackgroundJobType.SALES_INVOICE_ISSUE_BATCH
type ItemStatus = 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'CANCELLED'
export type InvoiceBatchItemState = { index: number; sourceNo: string; customerCode: string; status: ItemStatus; invoiceId?: string; invoiceNo?: string; attempts: number; error?: string }
export type InvoiceBatchState = { generation: number; stopRequested: boolean; items: InvoiceBatchItemState[] }
type BatchPayload = { ownerId: string; requestId: string; hash: string; providerFingerprint: string; items: InvoiceBatchItemDto[] }
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue
const message = (error: unknown) => error instanceof Error ? error.message.slice(0, 1500) : String(error).slice(0, 1500)

@Injectable()
export class SalesInvoiceBatchesService {
    private readonly logger = new Logger(SalesInvoiceBatchesService.name)
    constructor(private readonly prisma: PrismaService, private readonly jobs: BackgroundJobsService, private readonly queues: QueueFactory, private readonly invoices: SalesInvoicesService) {}

    private assertOwner(payload: BatchPayload, actor: ScopedActor) {
        if (payload.ownerId !== actor.userId && !actor.permissions?.includes('system.rbac.admin')) throw new ForbiddenException('Bạn không phụ trách đợt xuất này.')
    }

    private readState(run: { metrics: Prisma.JsonValue; payload: Prisma.JsonValue }) {
        const state = run.metrics as unknown as InvoiceBatchState
        const payload = run.payload as unknown as BatchPayload
        if (!Array.isArray(state?.items) || !Array.isArray(payload?.items) || !payload.ownerId) throw new BadRequestException('Dữ liệu đợt xuất không hợp lệ.')
        return { state, payload }
    }

    private view(run: any, includeItems = true) {
        const { state } = this.readState(run)
        const counts = { total: state.items.length, done: 0, failed: 0, pending: 0, running: 0, cancelled: 0 }
        for (const item of state.items) counts[({ DONE: 'done', FAILED: 'failed', PENDING: 'pending', RUNNING: 'running', CANCELLED: 'cancelled' } as const)[item.status]]++
        return { id: run.id, status: run.status, generation: state.generation, stopRequested: state.stopRequested, counts,
            queuedAt: run.queuedAt, startedAt: run.startedAt, finishedAt: run.finishedAt, error: run.error,
            ...(includeItems ? { items: state.items } : {}) }
    }

    private async find(id: string) {
        const run = await this.prisma.backgroundJobRun.findFirst({ where: { id, job: { type: INVOICE_BATCH_TYPE } }, include: { job: true } })
        if (!run) throw new NotFoundException('Không tìm thấy đợt xuất hóa đơn.')
        return run
    }

    async list(actor: ScopedActor) {
        const rows = await this.prisma.backgroundJobRun.findMany({ where: { job: { type: INVOICE_BATCH_TYPE }, payload: { path: ['ownerId'], equals: actor.userId ?? '' } }, orderBy: { queuedAt: 'desc' }, take: 20 })
        return rows.map(row => this.view(row, false))
    }

    async detail(id: string, actor: ScopedActor) {
        const run = await this.find(id)
        this.assertOwner(this.readState(run).payload, actor)
        return this.view(run)
    }

    async create(dto: CreateInvoiceBatchDto, actor: ScopedActor) {
        if (!actor.userId) throw new ForbiddenException('Thiếu người phát hành.')
        if (!dto.items?.length || dto.items.length > 1000) throw new BadRequestException('Mỗi đợt cần từ 1 đến 1.000 hóa đơn.')
        const keys = new Set<string>()
        for (const item of dto.items) {
            const source = item.source
            if (!source || (!!source.salesOrderId === !!source.withdrawalRequestId) || !source.expectedFingerprint) throw new BadRequestException('Mỗi hóa đơn phải có đúng một nguồn và phiên bản xem trước.')
            const key = `${source.salesOrderId ? 'order' : 'withdrawal'}:${source.salesOrderId ?? source.withdrawalRequestId}`
            if (keys.has(key)) throw new BadRequestException('Một chứng từ không được lặp trong cùng đợt xuất.')
            keys.add(key)
        }
        const hash = createHash('sha256').update(JSON.stringify(dto.items)).digest('hex')
        const providerFingerprint = await this.invoices.providerFingerprint()
        const job = await this.jobs.ensureJob(INVOICE_BATCH_TYPE, 'Phát hành hóa đơn hàng loạt')
        if (!job.enabled) throw new BadRequestException('Tác vụ phát hành hàng loạt đang tạm dừng.')
        const [orders, withdrawals] = await Promise.all([
            this.prisma.salesOrder.findMany({ where: { id: { in: dto.items.flatMap(item => item.source.salesOrderId ? [item.source.salesOrderId] : []) } }, select: { id: true, orderNo: true, customer: { select: { code: true } } } }),
            this.prisma.salesLotWithdrawalRequest.findMany({ where: { id: { in: dto.items.flatMap(item => item.source.withdrawalRequestId ? [item.source.withdrawalRequestId] : []) } }, select: { id: true, requestNo: true, customer: { select: { code: true } } } }),
        ])
        const labels = new Map([...orders.map(row => [row.id, { sourceNo: row.orderNo, customerCode: row.customer.code }] as const), ...withdrawals.map(row => [row.id, { sourceNo: row.requestNo, customerCode: row.customer.code }] as const)])
        if (labels.size !== dto.items.length) throw new BadRequestException('Có chứng từ nguồn không tồn tại.')
        const run = await this.prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`invoice-batch:${actor.userId}:${dto.requestId}`}))`
            const existing = await tx.backgroundJobRun.findFirst({ where: { jobId: job.id, AND: [ { payload: { path: ['ownerId'], equals: actor.userId! } }, { payload: { path: ['requestId'], equals: dto.requestId } } ] } })
            if (existing) {
                if (this.readState(existing).payload.hash !== hash) throw new BadRequestException('Mã yêu cầu này đã tạo đợt với nội dung khác. Mở lại đợt đã tạo để kiểm tra.')
                return existing
            }
            const items = dto.items.map(item => ({ ...item, source: { ...item.source, requestId: item.source.requestId ?? randomUUID() } }))
            const payload: BatchPayload = { ownerId: actor.userId!, requestId: dto.requestId, hash, providerFingerprint, items }
            const state: InvoiceBatchState = { generation: 1, stopRequested: false, items: items.map((item, index) => ({ index, ...labels.get((item.source.salesOrderId ?? item.source.withdrawalRequestId)!)!, status: 'PENDING', attempts: 0 })) }
            return tx.backgroundJobRun.create({ data: { jobId: job.id, payload: json(payload), metrics: json(state), status: BackgroundJobStatus.PENDING } })
        })
        // The database is the durable hand-off. The recovery poller also enqueues
        // committed runs if Redis is unavailable or the web process dies here.
        void this.enqueue(run.id, this.readState(run).state.generation).catch(error => this.logger.warn(`Đợt ${run.id} chờ khôi phục hàng đợi: ${message(error)}`))
        return this.view(run)
    }

    async enqueue(id: string, generation: number) {
        return this.jobs.enqueueRun({ type: INVOICE_BATCH_TYPE, queueName: INVOICE_BATCH_QUEUE, runId: id,
            jobId: `invoice-batch-${id}-${generation}`, payloadRef: { generation }, profile: 'invoice_publish' })
    }

    private async mutate<T>(id: string, fn: (run: any, state: InvoiceBatchState, payload: BatchPayload) => T | Promise<T>): Promise<T> {
        return this.prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT "id" FROM "BackgroundJobRun" WHERE "id" = ${id}::uuid FOR UPDATE`
            const run = await tx.backgroundJobRun.findFirst({ where: { id, job: { type: INVOICE_BATCH_TYPE } }, include: { job: true } })
            if (!run) throw new NotFoundException('Không tìm thấy đợt xuất.')
            const { state, payload } = this.readState(run)
            const result = await fn(run, state, payload)
            await tx.backgroundJobRun.update({ where: { id }, data: { metrics: json(state), status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, error: run.error } })
            return result
        })
    }

    async stop(id: string, actor: ScopedActor) {
        await this.mutate(id, (run, state, payload) => {
            this.assertOwner(payload, actor)
            if (run.status !== BackgroundJobStatus.PENDING && run.status !== BackgroundJobStatus.PROCESSING) return
            state.stopRequested = true
            for (const item of state.items) if (item.status === 'PENDING') item.status = 'CANCELLED'
            if (!state.items.some(item => item.status === 'RUNNING')) {
                run.status = state.items.some(item => item.status === 'FAILED') ? BackgroundJobStatus.FAILED : BackgroundJobStatus.SUCCESS
                run.finishedAt = new Date()
            }
        })
        return this.detail(id, actor)
    }

    async retry(id: string, actor: ScopedActor) {
        const generation = await this.mutate(id, (run, state, payload) => {
            this.assertOwner(payload, actor)
            if (run.status === BackgroundJobStatus.PENDING || run.status === BackgroundJobStatus.PROCESSING) return state.generation
            if (!state.items.some(item => ['FAILED', 'CANCELLED', 'RUNNING'].includes(item.status))) throw new BadRequestException('Đợt này không còn hóa đơn cần thử lại.')
            for (const item of state.items) if (item.status !== 'DONE') { item.status = 'PENDING'; delete item.error }
            state.generation++; state.stopRequested = false
            run.status = BackgroundJobStatus.PENDING; run.finishedAt = null; run.error = null
            return state.generation
        })
        void this.enqueue(id, generation).catch(error => this.logger.warn(`Chờ khôi phục đợt ${id}: ${message(error)}`))
        return this.detail(id, actor)
    }

    private async workerActor(ownerId: string): Promise<ScopedActor> {
        const user = await this.prisma.user.findUnique({ where: { id: ownerId }, include: { roleBindings: {
            where: { startAt: { lte: new Date() }, OR: [{ endAt: null }, { endAt: { gt: new Date() } }] },
            include: { role: { include: { perms: { include: { permission: true } } } } },
        } } })
        const permissions = user?.roleBindings.flatMap(binding => binding.role.perms.map(item => item.permission.code)) ?? []
        if (!user?.isActive || (!permissions.includes(PERMISSIONS.sales.invoiceIssue) && !permissions.includes('system.rbac.admin'))) throw new ForbiddenException('Người tạo đợt không còn quyền phát hành hóa đơn.')
        return { userId: ownerId, permissions, scopes: user.roleBindings.map(binding => ({ type: binding.scopeType, scopeId: binding.scopeId })) }
    }

    async process(id: string, generation: number) {
        while (true) {
            const claim = await this.mutate(id, (run, state, payload) => {
                if (state.generation !== generation || run.status === BackgroundJobStatus.SUCCESS || run.status === BackgroundJobStatus.FAILED) return null
                if (!run.job.enabled) throw new Error('Tác vụ phát hành hàng loạt đang tạm dừng.')
                if (state.stopRequested) for (const item of state.items) if (item.status === 'PENDING') item.status = 'CANCELLED'
                const item = state.items.find(item => item.status === 'RUNNING') ?? state.items.find(item => item.status === 'PENDING')
                if (!item) {
                    run.status = state.items.some(item => item.status === 'FAILED') ? BackgroundJobStatus.FAILED : BackgroundJobStatus.SUCCESS
                    run.finishedAt = new Date(); run.error = null
                    return null
                }
                run.status = BackgroundJobStatus.PROCESSING; run.startedAt ??= new Date(); run.error = null
                item.status = 'RUNNING'; item.attempts++; delete item.error
                return { item: { ...item }, request: payload.items[item.index], ownerId: payload.ownerId, providerFingerprint: payload.providerFingerprint }
            })
            if (!claim) return
            try {
                const actor = await this.workerActor(claim.ownerId)
                if (await this.invoices.providerFingerprint() !== claim.providerFingerprint) throw new BadRequestException({ code: 'INVOICE_BATCH_PROVIDER_CHANGED', message: 'Môi trường/tài khoản/ký hiệu MISA đã đổi. Dừng để kiểm tra cấu hình của đợt xuất.' })
                const invoice = claim.item.invoiceId ? { id: claim.item.invoiceId } : await this.invoices.createDraft(claim.request.source, actor)
                await this.mutate(id, (_run, state) => { state.items[claim.item.index].invoiceId = invoice.id })
                const issued = await this.invoices.issue(invoice.id, actor, { overrideMissingPurchaseInvoice: claim.request.overrideMissingPurchaseInvoice, expectedProviderFingerprint: claim.providerFingerprint })
                await this.mutate(id, (_run, state) => { const item = state.items[claim.item.index]; item.status = 'DONE'; item.invoiceNo = issued.misaInvoiceNo ?? issued.invoiceNoInternal })
            } catch (error) {
                const response = (error as any)?.getResponse?.()
                if (response?.code === 'INVOICE_ISSUE_IN_PROGRESS') throw error // recover via BullMQ backoff with the SAME invoice id
                await this.mutate(id, (_run, state) => {
                    const item = state.items[claim.item.index]; item.status = 'FAILED'; item.error = message(error)
                    if (response?.code === 'INVOICE_BATCH_PROVIDER_CHANGED' || error instanceof ForbiddenException) {
                        state.stopRequested = true
                        for (const pending of state.items) if (pending.status === 'PENDING') pending.status = 'CANCELLED'
                    }
                })
            }
        }
    }

    async infrastructureFailed(id: string, generation: number, error: unknown) {
        await this.mutate(id, (run, state) => {
            if (state.generation !== generation || run.status === BackgroundJobStatus.SUCCESS) return
            run.status = BackgroundJobStatus.FAILED; run.finishedAt = new Date(); run.error = message(error)
        })
    }

    async recover() {
        const rows = await this.prisma.backgroundJobRun.findMany({ where: { job: { type: INVOICE_BATCH_TYPE, enabled: true }, status: { in: [BackgroundJobStatus.PENDING, BackgroundJobStatus.PROCESSING] } }, orderBy: { queuedAt: 'asc' }, take: 100 })
        const queue = this.queues.getQueue(INVOICE_BATCH_QUEUE)
        for (const run of rows) {
            const generation = this.readState(run).state.generation
            const job = await queue.getJob(`invoice-batch-${run.id}-${generation}`)
            if (!job) await this.enqueue(run.id, generation)
            else if (await job.getState() === 'failed') await this.infrastructureFailed(run.id, generation, job.failedReason)
        }
    }
}
