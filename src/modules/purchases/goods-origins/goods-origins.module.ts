import { Module } from '@nestjs/common'
import { PrismaModule } from 'src/infra/prisma/prisma.module'
import { GoodsOriginsController } from './goods-origins.controller'
import { GoodsOriginsService } from './goods-origins.service'

@Module({
    imports: [PrismaModule],
    controllers: [GoodsOriginsController],
    providers: [GoodsOriginsService],
    exports: [GoodsOriginsService],
})
export class GoodsOriginsModule {}
