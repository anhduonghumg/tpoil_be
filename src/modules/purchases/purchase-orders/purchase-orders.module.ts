// src/modules/purchases/purchase-orders/purchase-orders.module.ts
import { Module } from '@nestjs/common'
import { PurchaseOrdersController } from './purchase-orders.controller'
import { PurchaseOrdersService } from './purchase-orders.service'
import { ContractCheckService } from './contract-check.service'
import { BackgroundJobsModule } from 'src/modules/background-jobs/background-jobs.module'
import { JobArtifactsModule } from 'src/modules/job-artifacts/job-artifacts.module'
import { CustomersModule } from 'src/modules/customers/customers.module'
import { PurchaseOrderTemplatesModule } from 'src/modules/purchases/order-templates/purchase-order-templates.module'

@Module({
    imports: [BackgroundJobsModule, JobArtifactsModule, CustomersModule, PurchaseOrderTemplatesModule],
    controllers: [PurchaseOrdersController],
    providers: [PurchaseOrdersService, ContractCheckService],
    exports: [PurchaseOrdersService],
})
export class PurchaseOrdersModule {}
