import { Test } from '@nestjs/testing'
import { WorkerModule } from 'src/worker-app.module'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { QUEUE_CONN } from 'src/infra/queue/queue.tokens'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { SalesInvoiceBatchesService } from './sales-invoice-batches.service'
import { SalesInvoicesWorker } from './sales-invoices.worker'

describe('Invoice worker module wiring', () => {
    it('resolves the existing worker application without starting consumers or sending invoices', async () => {
        const module = await Test.createTestingModule({ imports: [WorkerModule] })
            .overrideProvider(PrismaService).useValue({})
            .overrideProvider(QUEUE_CONN).useValue({ quit: jest.fn() })
            .overrideProvider(QueueFactory).useValue({})
            .compile()
        expect(module.get(SalesInvoiceBatchesService)).toBeDefined()
        expect(module.get(SalesInvoicesWorker)).toBeDefined()
        // compile() deliberately does not call init()/bootstrap(), so no consumers run.
        await module.close()
    })
})
