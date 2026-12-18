import { Module } from '@nestjs/common'
import { MisaClientService } from 'src/infra/misa/misa-client.service'
import { InputCoreModule } from 'src/modules/purchases/input-invoices/input.module'
import { IssuerCheck, IssuerScheduler, IssuerWorker } from './issuer-check'
import { OutputController } from './output.controller'

/**
 * Hóa đơn đầu ra đối chiếu với hóa đơn bán. Nguồn chính: meInvoice Phát hành (XML từng hóa đơn
 * hệ thống đã xuất). Nguồn MISA Bot vẫn giữ (chạy chung worker với đầu vào) nhưng chưa bật.
 */
@Module({ providers: [MisaClientService, IssuerCheck], exports: [IssuerCheck, MisaClientService] })
export class OutputCoreModule {}
@Module({ imports: [InputCoreModule, OutputCoreModule], controllers: [OutputController] })
export class OutputWebModule {}
@Module({ imports: [OutputCoreModule], providers: [IssuerWorker] })
export class OutputWorkerModule {}
@Module({ imports: [OutputCoreModule], providers: [IssuerScheduler] })
export class OutputSchedulerModule {}
