import { InputRemovalController } from './input-removal'
import { InputReviewController } from './input-review'
import { SupplierInvoicesModule } from '../supplier-invoices/supplier-invoices.module'
import { DraftController, InputDrafts } from './input-drafts'
import { Module } from '@nestjs/common'
import { InputController } from './input.controller'
import { InputScheduler, InputSync, InputWorker } from './input-sync'
import { MisaInput } from './misa-input'

@Module({ providers: [MisaInput, InputSync], exports: [InputSync, MisaInput] })
export class InputCoreModule {}
@Module({
    imports: [InputCoreModule, SupplierInvoicesModule],
    controllers: [InputRemovalController, InputController, DraftController, InputReviewController],
    providers: [InputDrafts],
})
export class InputWebModule {}
@Module({ imports: [InputCoreModule], providers: [InputWorker] })
export class InputWorkerModule {}
@Module({ imports: [InputCoreModule], providers: [InputScheduler] })
export class InputSchedulerModule {}
