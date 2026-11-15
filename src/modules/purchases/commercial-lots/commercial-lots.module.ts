import { Module } from '@nestjs/common'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { GoodsReceiptPostingService } from 'src/modules/inventory/goods-receipt-posting.service'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { WorkflowAccessService } from 'src/modules/workflow/workflow-access.service'
import { CommercialLotsController } from './commercial-lots.controller'
import { UploadModule } from 'src/modules/uploads/uploads.module'
import { GoogleDriveModule } from 'src/infra/google-drive/google-drive.module'
import { CommercialLotDossierController } from './commercial-lot-dossier.controller'
import { CommercialLotDossierService, CommercialLotFilesService } from './commercial-lot-dossier.service'
import { CommercialLotsService } from './commercial-lots.service'

@Module({
    imports: [UploadModule, GoogleDriveModule],
    controllers: [CommercialLotsController, CommercialLotDossierController],
    providers: [
        CommercialLotsService,
        GoodsReceiptPostingService,
        InventoryCoreService,
        PermissionsGuard,
        WorkflowAccessService,
        CommercialLotFilesService,
        CommercialLotDossierService,
    ],
    exports: [CommercialLotsService, CommercialLotDossierService],
})
export class CommercialLotsModule {}
