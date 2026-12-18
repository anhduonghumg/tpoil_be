import { OutputWorkerModule } from './modules/sales/output-invoices/output.module'
import { InputWorkerModule } from './modules/purchases/input-invoices/input.module'
import { Module } from '@nestjs/common'
import { SalesInvoicesWorkerModule } from './modules/sales/sales-invoices.worker.module'
import { PrismaModule } from './infra/prisma/prisma.module'
import { QueueModule } from './infra/queue/queue.module'
import { PdfModule } from './infra/pdf/pdf.module'
import { AppLoggingModule } from './infra/logging/logging.module'

import { BackgroundJobsModule } from './modules/background-jobs/background-jobs.module'
import { JobArtifactsModule } from './modules/job-artifacts/job-artifacts.module'
import { PriceBulletinsModule } from './modules/price-bulletins/price-bulletins.module'
import { CronWorkerModule } from './modules/cron/cron-worker.module'
import { MailModule } from './mail/mail.module'
import { ContractsModule } from './modules/contracts/contracts.module'
import { CronModule } from './modules/cron/cron.module'
import { PriceBulletinsWorkerModule } from './modules/price-bulletins/price-bulletins.worker.module'
import { SupplierInvoicesWorkerModule } from './modules/purchases/supplier-invoices/supplier-invoices.worker.module'
import { PurchaseOrdersWorkerModule } from './modules/purchases/purchase-orders/purchase-orders.worker.module'
import { NotificationsModule } from './modules/notifications/notifications.module'
import { WorkflowWorkerModule } from './modules/workflow/workflow.worker.module'
import { BackupsWorkerModule } from './modules/backups/backups.worker.module'

@Module({
    imports: [
        SalesInvoicesWorkerModule,
        PrismaModule,
        QueueModule,
        PdfModule,
        AppLoggingModule,
        PriceBulletinsModule,
        CronWorkerModule,
        CronModule,
        MailModule,
        ContractsModule,
        SupplierInvoicesWorkerModule,
        InputWorkerModule,
        OutputWorkerModule,

        BackgroundJobsModule,
        JobArtifactsModule,
        PriceBulletinsWorkerModule,
        PurchaseOrdersWorkerModule,
        NotificationsModule,
        WorkflowWorkerModule,
        BackupsWorkerModule,
    ],
})
export class WorkerModule {}
