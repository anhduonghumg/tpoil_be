import { Module } from '@nestjs/common'
import { PrismaModule } from '../../infra/prisma/prisma.module'
import { BankingController } from './banking.controller'
import { BankingService } from './banking.service'
import { BankImportTemplatesModule } from '../bank-import-templates/bank-import-templates.module'
import { UploadModule } from '../uploads/uploads.module'
import { TermPaymentBatchesController } from './term-payment-batches.controller'
import { TermPaymentBatchesService } from './term-payment-batches.service'
import { GeneralPaymentRequestsController } from './general-payment-requests.controller'
import { GeneralPaymentRequestsService } from './general-payment-requests.service'
import { BankCounterpartyRecognizer } from './bank-counterparty-recognizer.service'
import { CommercialPaymentReconciliationService } from './commercial-payment-reconciliation.service'
import { CommercialPaymentsModule } from '../purchases/commercial-payments/commercial-payments.module'
import { PaymentPlansController } from './payment-plans.controller'
import { BankCashPositionController } from './bank-cash-position.controller'
import { BankCashPositionService } from './bank-cash-position.service'
import { OutgoingMatchController } from './outgoing-match.controller'
import { IncomingOtherController } from './incoming-other.controller'
import { IncomingOtherService } from './incoming-other.service'
import { OutgoingMatchService } from './outgoing-match.service'
import { PaymentQueueService } from './payment-queue.service'

@Module({
    imports: [PrismaModule, BankImportTemplatesModule, UploadModule, CommercialPaymentsModule],
    controllers: [BankingController, TermPaymentBatchesController, GeneralPaymentRequestsController, PaymentPlansController, BankCashPositionController, OutgoingMatchController, IncomingOtherController],
    providers: [BankCashPositionService, BankingService, TermPaymentBatchesService, GeneralPaymentRequestsService, BankCounterpartyRecognizer, CommercialPaymentReconciliationService, OutgoingMatchService, PaymentQueueService, IncomingOtherService],
    exports: [BankingService, TermPaymentBatchesService, BankCounterpartyRecognizer],
})
export class BankingModule {}
