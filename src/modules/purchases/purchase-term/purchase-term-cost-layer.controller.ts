import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { ConsumeTermCostLayerDto } from './dto/consume-term-cost-layer.dto'
import { PurchaseTermCostLayerService } from './purchase-term-cost-layer.service'

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-term/cost-layers')
export class PurchaseTermCostLayerController {
    constructor(private readonly service: PurchaseTermCostLayerService) {}

    @Get('open')
    @RequirePermissions(PERMISSIONS.purchases.view)
    listOpen(@Query('supplierLocationId') supplierLocationId?: string, @Query('productId') productId?: string) {
        return this.service.listOpenLayers({ supplierLocationId, productId })
    }

    @Post('consume/preview')
    @RequirePermissions(PERMISSIONS.purchases.view)
    preview(@Body() dto: ConsumeTermCostLayerDto) {
        return this.service.previewConsume(dto)
    }

    @Post('consume/commit')
    @RequirePermissions(PERMISSIONS.system.rbacAdmin)
    commit(@Body() dto: ConsumeTermCostLayerDto) {
        return this.service.commitConsume(dto)
    }
}
