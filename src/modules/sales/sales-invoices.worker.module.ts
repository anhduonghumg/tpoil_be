import { Module } from '@nestjs/common'
import { SalesOrdersModule } from './sales-orders.module'
import { SalesInvoicesWorker } from './sales-invoices.worker'

@Module({ imports: [SalesOrdersModule], providers: [SalesInvoicesWorker] })
export class SalesInvoicesWorkerModule {}
