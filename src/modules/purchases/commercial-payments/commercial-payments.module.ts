import { Module } from '@nestjs/common'
import { CommercialPaymentsController } from './commercial-payments.controller'
import { CommercialPaymentsService } from './commercial-payments.service'
import { PaymentPlansService } from './payment-plans.service'

@Module({
    controllers: [CommercialPaymentsController],
    providers: [CommercialPaymentsService, PaymentPlansService],
    exports: [CommercialPaymentsService, PaymentPlansService],
})
export class CommercialPaymentsModule {}
