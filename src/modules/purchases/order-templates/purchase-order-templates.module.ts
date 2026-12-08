import { Module } from '@nestjs/common'
import { PrismaModule } from 'src/infra/prisma/prisma.module'
import { PurchaseOrderTemplatesController } from './purchase-order-templates.controller'
import { PurchaseOrderTemplatesService } from './purchase-order-templates.service'

@Module({
    imports: [PrismaModule],
    controllers: [PurchaseOrderTemplatesController],
    providers: [PurchaseOrderTemplatesService],
    exports: [PurchaseOrderTemplatesService],
})
export class PurchaseOrderTemplatesModule {}
