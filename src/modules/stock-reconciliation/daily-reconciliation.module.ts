import { Module } from '@nestjs/common'
import { PrismaModule } from 'src/infra/prisma/prisma.module'
import { SalesWarehouseScopeService } from 'src/modules/sales/sales-warehouse-scope.service'
import { DailyReconciliationController } from './daily-reconciliation.controller'
import { DailyReconciliationService } from './daily-reconciliation.service'
import { MisaReconciliationController } from './misa/misa-reconciliation.controller'
import { MisaReconciliationService } from './misa/misa-reconciliation.service'

@Module({
    imports: [PrismaModule],
    controllers: [DailyReconciliationController, MisaReconciliationController],
    providers: [DailyReconciliationService, MisaReconciliationService, SalesWarehouseScopeService],
})
export class DailyReconciliationModule {}
