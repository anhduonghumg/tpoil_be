import { BackgroundJobsService } from './background-jobs.service'
import { BackgroundJobType } from '@prisma/client'

describe('Shared background job enqueue', () => {
    it('preserves the caller jobId so durable recovery cannot enqueue duplicate jobs', async () => {
        const add = jest.fn().mockResolvedValue({})
        const queues: any = { getQueue: () => ({ add }), jobOpts: () => ({ attempts: 8 }) }
        const service = new BackgroundJobsService({} as any, queues)
        await service.enqueueRun({ type: BackgroundJobType.SALES_INVOICE_ISSUE_BATCH, queueName: 'invoices', runId: 'run', jobId: 'stable-id', payloadRef: { generation: 1 }, profile: 'invoice_publish' })
        expect(add).toHaveBeenCalledWith(BackgroundJobType.SALES_INVOICE_ISSUE_BATCH, { runId: 'run', payloadRef: { generation: 1 } }, { attempts: 8, jobId: 'stable-id' })
    })
})
