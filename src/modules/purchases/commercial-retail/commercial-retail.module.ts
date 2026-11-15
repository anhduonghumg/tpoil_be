import { Module } from '@nestjs/common'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { WorkflowAccessService } from 'src/modules/workflow/workflow-access.service'
import { CommercialLotsModule } from '../commercial-lots/commercial-lots.module'
import { CommercialRetailController } from './commercial-retail.controller'
import { CommercialRetailDossierController } from './commercial-retail-dossier.controller'
import { CommercialRetailService } from './commercial-retail.service'

@Module({
    imports: [CommercialLotsModule],
    controllers: [CommercialRetailController, CommercialRetailDossierController],
    providers: [CommercialRetailService, WorkflowAccessService, PermissionsGuard],
    exports: [CommercialRetailService],
})
export class CommercialRetailModule {}
