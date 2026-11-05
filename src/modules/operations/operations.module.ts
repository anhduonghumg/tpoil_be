import { Module } from '@nestjs/common'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { OperationsController } from './operations.controller'
import { OperationsDashboardService } from './operations-dashboard.service'
import { WarehouseDashboardService } from './warehouse-dashboard.service'
import { RoadOperationsService } from './road-operations.service'
import { ShipCharterService } from './ship-charter.service'
import { WarehouseOperationsService } from './warehouse-operations.service'
import { DailyStockReportService } from './daily-stock-report.service'
import { CustomersModule } from 'src/modules/customers/customers.module'
import { GoodsReceiptPostingService } from 'src/modules/inventory/goods-receipt-posting.service'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { SalesOrdersModule } from 'src/modules/sales/sales-orders.module'
import { SalesWarehouseScopeService } from 'src/modules/sales/sales-warehouse-scope.service'

@Module({
    // SalesOrdersModule: phiếu chuyển kho gắn đơn bán phải dời lệnh xuất đang chờ sang kho đến.
    imports: [CustomersModule, SalesOrdersModule],
    controllers: [OperationsController],
    providers: [
        PermissionsGuard,
        InventoryCoreService,
        GoodsReceiptPostingService,
        SalesWarehouseScopeService,
        ShipCharterService,
        WarehouseOperationsService,
        RoadOperationsService,
        OperationsDashboardService,
        WarehouseDashboardService,
        DailyStockReportService,
    ],
    exports: [InventoryCoreService, GoodsReceiptPostingService],
})
export class OperationsModule {}
