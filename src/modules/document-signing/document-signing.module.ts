import { Module } from '@nestjs/common'
import { EasySignClient } from 'src/infra/easysign/easysign-client'
import { GoogleDriveModule } from 'src/infra/google-drive/google-drive.module'
import { BuyerSignatureService } from './buyer-signature.service'
import { DocumentSigningService } from './document-signing.service'
import { SigningSettingsController } from './signing-settings.controller'
import { SigningFilesController } from './signing-files.controller'
import { SigningSettingsService } from './signing-settings.service'
import { SigningStorageService } from './signing-storage.service'
import { SigningTrustService } from './signing-trust.service'
import { SigningWorker } from './signing.worker'

@Module({
    imports: [GoogleDriveModule],
    controllers: [SigningSettingsController, SigningFilesController],
    providers: [
        EasySignClient,
        SigningSettingsService,
        SigningStorageService,
        SigningTrustService,
        DocumentSigningService,
        BuyerSignatureService,
        SigningWorker,
    ],
    exports: [DocumentSigningService, BuyerSignatureService],
})
export class DocumentSigningModule {}
