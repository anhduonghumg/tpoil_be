import { Module } from '@nestjs/common'
import { PrismaModule } from 'src/infra/prisma/prisma.module'
import { SalesWarehouseScopeService } from 'src/modules/sales/sales-warehouse-scope.service'
import { DailyReconciliationController } from './daily-reconciliation.controller'
import { DailyReconciliationService } from './daily-reconciliation.service'

@Module({
    imports: [PrismaModule],
    controllers: [DailyReconciliationController],
    providers: [DailyReconciliationService, SalesWarehouseScopeService],
})
export class DailyReconciliationModule {}
