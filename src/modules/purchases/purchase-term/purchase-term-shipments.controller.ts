import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { CreateTermShipmentDto, UpdateTermShipmentDto } from './dto/term-shipment.dto'
import { PurchaseTermShipmentsService } from './purchase-term-shipments.service'

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-terms')
export class PurchaseTermShipmentsController {
    constructor(private readonly service: PurchaseTermShipmentsService) {}

    @Get(':purchaseOrderId/shipments')
    @RequirePermissions(PERMISSIONS.purchases.view, PERMISSIONS.operations.view)
    list(@Param('purchaseOrderId') purchaseOrderId: string) {
        return this.service.list(purchaseOrderId)
    }

    @Post(':purchaseOrderId/shipments')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.operations.charterManage)
    create(@Param('purchaseOrderId') purchaseOrderId: string, @Body() dto: CreateTermShipmentDto) {
        return this.service.create(purchaseOrderId, dto)
    }

    @Patch(':purchaseOrderId/shipments/:shipmentId')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.operations.charterManage)
    update(@Param('purchaseOrderId') purchaseOrderId: string, @Param('shipmentId') shipmentId: string, @Body() dto: UpdateTermShipmentDto) {
        return this.service.update(purchaseOrderId, shipmentId, dto)
    }

    @Delete(':purchaseOrderId/shipments/:shipmentId')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.operations.charterManage)
    remove(@Param('purchaseOrderId') purchaseOrderId: string, @Param('shipmentId') shipmentId: string) {
        return this.service.remove(purchaseOrderId, shipmentId)
    }
}
