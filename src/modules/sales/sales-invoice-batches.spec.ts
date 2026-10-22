import { BackgroundJobStatus, BackgroundJobType } from '@prisma/client'
import { SalesInvoiceBatchesService } from './sales-invoice-batches.service'

describe('Durable invoice batch worker', () => {
    function setup(count = 3) {
        const run: any = { id: 'run', jobId: 'job', status: BackgroundJobStatus.PENDING, queuedAt: new Date(), job: { type: BackgroundJobType.SALES_INVOICE_ISSUE_BATCH, enabled: true },
            payload: { ownerId: 'accountant', requestId: 'request', hash: 'hash', providerFingerprint: 'provider', items: Array.from({ length: count }, (_, index) => ({ source: { salesOrderId: `order-${index}`, requestId: `request-${index}`, expectedFingerprint: 'frozen-preview' } })) },
            metrics: { generation: 1, stopRequested: false, items: Array.from({ length: count }, (_, index) => ({ index, sourceNo: `DB${index}`, customerCode: 'KH', status: 'PENDING', attempts: 0 })) } }
        let disconnected = false
        const tx: any = { $queryRaw: jest.fn().mockResolvedValue([]), backgroundJobRun: {
            findFirst: jest.fn(async () => structuredClone(run)),
            update: jest.fn(async ({ data }) => { if (disconnected) throw Error('database disconnected'); Object.assign(run, structuredClone(data)); return run }),
        } }
        const prisma: any = { $transaction: jest.fn(fn => fn(tx)), backgroundJobRun: { findFirst: jest.fn(async () => structuredClone(run)) } }
        const jobs: any = { enqueueRun: jest.fn().mockResolvedValue({}) }
        const invoices: any = { providerFingerprint: jest.fn().mockResolvedValue('provider'), createDraft: jest.fn(async source => ({ id: `invoice-${source.salesOrderId}` })), issue: jest.fn(async id => ({ id, misaInvoiceNo: `MISA-${id}` })) }
        const queue = { getJob: jest.fn().mockResolvedValue(null) }
        const queues: any = { getQueue: () => queue }
        const service: any = new SalesInvoiceBatchesService(prisma, jobs, queues, invoices)
        jest.spyOn(service, 'workerActor').mockResolvedValue({ userId: 'accountant', permissions: ['sales.invoice.issue'] })
        return { service, run, tx, prisma, jobs, invoices, queue, setDisconnected(value: boolean) { disconnected = value } }
    }
    it('processes 100 invoices entirely on the worker with a durable checkpoint per invoice', async () => {
        const { service, run, invoices, tx } = setup(100)
        await service.process('run', 1)
        expect(run.status).toBe('SUCCESS')
        expect(run.metrics.items.every((item: any) => item.status === 'DONE' && item.invoiceId)).toBe(true)
        expect(invoices.issue).toHaveBeenCalledTimes(100)
        expect(tx.$queryRaw).toHaveBeenCalled()
        for (const [source] of invoices.createDraft.mock.calls) expect(source.expectedFingerprint).toBe('frozen-preview')
    })
    it('retries only the failed item and reuses its existing invoice id', async () => {
        const { service, run, invoices } = setup(100)
        let failed = false
        invoices.issue.mockImplementation(async (id: string) => { if (id === 'invoice-order-17' && !failed) { failed = true; throw Error('MISA timeout') }; return { misaInvoiceNo: id } })
        await service.process('run', 1)
        expect(run.status).toBe('FAILED')
        expect(run.metrics.items.filter((item: any) => item.status === 'DONE')).toHaveLength(99)
        await service.retry('run', { userId: 'accountant' })
        await service.process('run', 2)
        expect(run.status).toBe('SUCCESS')
        expect(invoices.createDraft).toHaveBeenCalledTimes(100)
        expect(invoices.issue).toHaveBeenCalledTimes(101)
        expect(invoices.issue.mock.calls.at(-1)[0]).toBe('invoice-order-17')
    })
    it('recovers a worker crash after MISA success but before the database checkpoint', async () => {
        const { service, run, invoices, setDisconnected } = setup(1)
        let published = false, realPublishCount = 0
        invoices.issue.mockImplementation(async () => {
            if (!published) { realPublishCount++; published = true; setDisconnected(true) }
            return { misaInvoiceNo: 'MISA-01' }
        })
        await expect(service.process('run', 1)).rejects.toThrow('disconnected')
        expect(run.metrics.items[0]).toMatchObject({ status: 'RUNNING', invoiceId: 'invoice-order-0' })
        setDisconnected(false)
        // A fresh processor reads the persisted run, not component/browser memory.
        await service.process('run', 1)
        expect(run.status).toBe('SUCCESS')
        expect(invoices.createDraft).toHaveBeenCalledTimes(1)
        expect(realPublishCount).toBe(1)
    })
    it('stops only unstarted items and resumes without resending successful invoices', async () => {
        const { service, run, invoices } = setup()
        invoices.issue.mockImplementation(async () => { await service.stop('run', { userId: 'accountant' }); return { misaInvoiceNo: 'MISA' } })
        await service.process('run', 1)
        expect(run.metrics.items.map((item: any) => item.status)).toEqual(['DONE', 'CANCELLED', 'CANCELLED'])
        invoices.issue.mockResolvedValue({ misaInvoiceNo: 'MISA' })
        await service.retry('run', { userId: 'accountant' })
        await service.process('run', 2)
        expect(invoices.issue).toHaveBeenCalledTimes(3)
        expect(run.status).toBe('SUCCESS')
    })
    it('rejects another user reading/stopping/retrying the batch', async () => {
        const { service, run } = setup()
        await expect(service.detail('run', { userId: 'other' })).rejects.toThrow('không phụ trách')
        await expect(service.stop('run', { userId: 'other' })).rejects.toThrow('không phụ trách')
        await expect(service.retry('run', { userId: 'other' })).rejects.toThrow('không phụ trách')
        expect(run.metrics.stopRequested).toBe(false)
    })
    it('ignores stale queued generations and backs off when an invoice is already in flight', async () => {
        const { service, run, invoices } = setup()
        await service.process('run', 0)
        expect(invoices.issue).not.toHaveBeenCalled()
        invoices.issue.mockRejectedValue({ getResponse: () => ({ code: 'INVOICE_ISSUE_IN_PROGRESS' }) })
        await expect(service.process('run', 1)).rejects.toBeDefined()
        expect(run.metrics.items[0].status).toBe('RUNNING')
        expect(run.metrics.items[1].status).toBe('PENDING')
    })
    it('recovers a committed run whose enqueue was lost, with a stable queue job id', async () => {
        const { service, run, prisma, jobs } = setup()
        prisma.backgroundJobRun.findMany = jest.fn().mockResolvedValue([run])
        await service.recover()
        expect(jobs.enqueueRun).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run', jobId: 'invoice-batch-run-1', profile: 'invoice_publish' }))
    })
    it('stops when MISA environment/account/series changed after the batch was accepted', async () => {
        const { service, run, invoices } = setup()
        invoices.providerFingerprint.mockResolvedValue('different-provider')
        await service.process('run', 1)
        expect(invoices.createDraft).not.toHaveBeenCalled()
        expect(invoices.issue).not.toHaveBeenCalled()
        expect(run.metrics.items.map((item: any) => item.status)).toEqual(['FAILED', 'CANCELLED', 'CANCELLED'])
        expect(run.status).toBe('FAILED')
    })
    it('rechecks current user permissions and stops when issuing authority was revoked', async () => {
        const { service, run, prisma, invoices } = setup()
        service.workerActor.mockRestore()
        prisma.user = { findUnique: jest.fn().mockResolvedValue({ isActive: false, roleBindings: [] }) }
        await service.process('run', 1)
        expect(invoices.issue).not.toHaveBeenCalled()
        expect(run.metrics.items.map((item: any) => item.status)).toEqual(['FAILED', 'CANCELLED', 'CANCELLED'])
    })
    it('commits a durable run even if Redis enqueue fails and deduplicates a lost HTTP acknowledgement', async () => {
        const { service, run, prisma, tx, jobs } = setup(1)
        jobs.ensureJob = jest.fn().mockResolvedValue({ id: 'job', enabled: true })
        jobs.enqueueRun.mockRejectedValue(Error('Redis temporarily offline'))
        prisma.salesOrder = { findMany: jest.fn().mockResolvedValue([{ id: 'order-0', orderNo: 'DB01', customer: { code: 'KH' } }]) }
        prisma.salesLotWithdrawalRequest = { findMany: jest.fn().mockResolvedValue([]) }
        let created = false
        tx.backgroundJobRun.findFirst.mockImplementation(async () => created ? structuredClone(run) : null)
        tx.backgroundJobRun.create = jest.fn(async ({ data }) => { Object.assign(run, structuredClone(data)); created = true; return structuredClone(run) })
        const dto = { requestId: 'same-http-request', items: [{ source: { salesOrderId: 'order-0', expectedFingerprint: 'frozen' } }] }
        const first = await service.create(dto, { userId: 'accountant' })
        const second = await service.create(dto, { userId: 'accountant' })
        expect(first.id).toBe(second.id)
        expect(first.status).toBe('PENDING')
        expect(tx.backgroundJobRun.create).toHaveBeenCalledTimes(1)
        expect(run.payload.items[0].source.requestId).toBeDefined()
        expect(run.payload.providerFingerprint).toBe('provider')
    })
})
