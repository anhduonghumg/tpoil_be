import { PurchaseTermDossierController } from './purchase-term-dossier.controller'
import { PurchaseTermDossierService } from './purchase-term-dossier.service'
import { Module } from '@nestjs/common'

import { PurchaseTermCostLayerController } from './purchase-term-cost-layer.controller'
import { PurchaseTermCostLayerService } from './purchase-term-cost-layer.service'
import { PurchaseTermLogisticsCostsController } from './purchase-term-logistics-costs.controller'
import { PurchaseTermLogisticsCostsService } from './purchase-term-logistics-costs.service'
import { PurchaseTermFlowDocumentsController } from './purchase-term-flow-documents.controller'
import { PurchaseTermFlowDocumentsService } from './purchase-term-flow-documents.service'
import { PurchaseTermNextActionService } from './purchase-term-next-action.service'
import { PurchaseTermOrdersController } from './purchase-term-orders.controller'
import { PurchaseTermOrdersService } from './purchase-term-orders.service'
import { PurchaseTermOrderDocumentsController } from './purchase-term-order-documents.controller'
import { PurchaseTermOrderDocumentsService } from './purchase-term-order-documents.service'
import { PurchaseTermPricingController } from './purchase-term-pricing.controller'
import { PurchaseTermPricingService } from './purchase-term-pricing.service'
import { PurchaseTermReceiptsController } from './purchase-term-receipts.controller'
import { PurchaseTermReceiptsService } from './purchase-term-receipts.service'
import { PurchaseTermShipmentsController } from './purchase-term-shipments.controller'
import { PurchaseTermShipmentsService } from './purchase-term-shipments.service'
import { VcbFxService } from './vcb-fx.service'
import { PrismaModule } from 'src/infra/prisma/prisma.module'
import { VcbFxRatesModule } from 'src/modules/vcb-fx-rates/vcb-fx-rates.module'
import { EnvironmentTaxesModule } from 'src/modules/environment-taxes/environment-taxes.module'
import { UploadModule } from 'src/modules/uploads/uploads.module'
import { GoogleDriveModule } from 'src/infra/google-drive/google-drive.module'
import { PurchaseTermFilesService } from './purchase-term-files.service'
import { PurchaseTermHaiLinhController } from './purchase-term-hai-linh.controller'
import { PurchaseTermHaiLinhService } from './purchase-term-hai-linh.service'
import { CommercialPaymentsModule } from 'src/modules/purchases/commercial-payments/commercial-payments.module'
import { GoodsReceiptPostingService } from 'src/modules/inventory/goods-receipt-posting.service'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { SalesWarehouseScopeService } from 'src/modules/sales/sales-warehouse-scope.service'
import { PurchaseOrderTemplatesModule } from 'src/modules/purchases/order-templates/purchase-order-templates.module'
import { GoodsOriginsModule } from 'src/modules/purchases/goods-origins/goods-origins.module'

@Module({
    imports: [PrismaModule, VcbFxRatesModule, EnvironmentTaxesModule, UploadModule, GoogleDriveModule, CommercialPaymentsModule, PurchaseOrderTemplatesModule, GoodsOriginsModule],
    controllers: [
        // Phải đứng trước PurchaseTermOrdersController: GET /purchase-terms/receipt-adjustments
        // sẽ bị route GET /purchase-terms/:id bắt mất nếu đăng ký sau (id = "receipt-adjustments" -> lỗi UUID).
        PurchaseTermReceiptsController,
        PurchaseTermOrdersController,
        PurchaseTermOrderDocumentsController,
        PurchaseTermFlowDocumentsController,
        PurchaseTermDossierController,
        PurchaseTermHaiLinhController,
        PurchaseTermPricingController,
        PurchaseTermCostLayerController,
        PurchaseTermShipmentsController,
        PurchaseTermLogisticsCostsController,
    ],
    providers: [
        SalesWarehouseScopeService,
        PurchaseTermOrdersService,
        PurchaseTermOrderDocumentsService,
        PurchaseTermFlowDocumentsService,
        PurchaseTermDossierService,
        PurchaseTermFilesService,
        PurchaseTermHaiLinhService,
        PurchaseTermReceiptsService,
        PurchaseTermPricingService,
        PurchaseTermCostLayerService,
        PurchaseTermNextActionService,
        PurchaseTermShipmentsService,
        PurchaseTermLogisticsCostsService,
        VcbFxService,
        InventoryCoreService,
        GoodsReceiptPostingService,
    ],
    exports: [
        PurchaseTermOrdersService,
        PurchaseTermOrderDocumentsService,
        PurchaseTermFlowDocumentsService,
        PurchaseTermReceiptsService,
        PurchaseTermPricingService,
        PurchaseTermCostLayerService,
        PurchaseTermNextActionService,
        PurchaseTermShipmentsService,
        PurchaseTermLogisticsCostsService,
    ],
})
export class PurchaseTermModule {}
