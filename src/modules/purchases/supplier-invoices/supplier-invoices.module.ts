import { Module } from '@nestjs/common'
import { SupplierInvoicesController } from './supplier-invoices.controller'
import { SupplierInvoicesService } from './supplier-invoices.service'
import { GoodsReceiptPostingService } from '../../inventory/goods-receipt-posting.service'
import { InventoryCoreService } from '../../inventory/inventory-core.service'
import { AccountingInventoryService } from '../../inventory/accounting-inventory.service'
import { GoogleDriveModule } from 'src/infra/google-drive/google-drive.module'
import { BackgroundJobsModule } from 'src/modules/background-jobs/background-jobs.module'
import { JobArtifactsModule } from 'src/modules/job-artifacts/job-artifacts.module'
import { SalesOrdersModule } from 'src/modules/sales/sales-orders.module'

@Module({
    // SalesOrdersModule: ghi sổ hóa đơn mở hàng chờ thì bù ngay cho đơn bán đang chờ bù.
    imports: [GoogleDriveModule, BackgroundJobsModule, JobArtifactsModule, SalesOrdersModule],
    controllers: [SupplierInvoicesController],
    providers: [
        SupplierInvoicesService,
        InventoryCoreService,
        AccountingInventoryService,
        GoodsReceiptPostingService,
    ],
    exports: [SupplierInvoicesService],
})
export class SupplierInvoicesModule {}
