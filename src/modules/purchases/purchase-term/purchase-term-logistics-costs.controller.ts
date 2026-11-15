import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { CreateTermLogisticsCostDto, UpdateTermLogisticsCostDto } from './dto/term-logistics-cost.dto'
import { PurchaseTermLogisticsCostsService } from './purchase-term-logistics-costs.service'

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-terms')
export class PurchaseTermLogisticsCostsController {
    constructor(private readonly service: PurchaseTermLogisticsCostsService) {}

    @Get(':purchaseOrderId/logistics-costs')
    @RequirePermissions(PERMISSIONS.purchases.view, PERMISSIONS.operations.view)
    list(@Param('purchaseOrderId') purchaseOrderId: string) {
        return this.service.list(purchaseOrderId)
    }

    @Post(':purchaseOrderId/logistics-costs')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.operations.charterManage, PERMISSIONS.operations.postTermCosts)
    create(@Param('purchaseOrderId') purchaseOrderId: string, @Body() dto: CreateTermLogisticsCostDto) {
        return this.service.create(purchaseOrderId, dto)
    }

    @Get(':purchaseOrderId/logistics-costs/:costId')
    @RequirePermissions(PERMISSIONS.purchases.view, PERMISSIONS.operations.view)
    detail(@Param('purchaseOrderId') purchaseOrderId: string, @Param('costId') costId: string) {
        return this.service.findById(purchaseOrderId, costId)
    }

    @Patch(':purchaseOrderId/logistics-costs/:costId')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.operations.charterManage, PERMISSIONS.operations.postTermCosts)
    update(@Param('purchaseOrderId') purchaseOrderId: string, @Param('costId') costId: string, @Body() dto: UpdateTermLogisticsCostDto) {
        return this.service.update(purchaseOrderId, costId, dto)
    }

    @Delete(':purchaseOrderId/logistics-costs/:costId')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.operations.charterManage, PERMISSIONS.operations.postTermCosts)
    remove(@Param('purchaseOrderId') purchaseOrderId: string, @Param('costId') costId: string) {
        return this.service.remove(purchaseOrderId, costId)
    }

    @Post(':purchaseOrderId/logistics-costs/:costId/confirm')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.operations.postTermCosts)
    confirm(@Param('purchaseOrderId') purchaseOrderId: string, @Param('costId') costId: string) {
        return this.service.confirm(purchaseOrderId, costId)
    }

    @Post(':purchaseOrderId/logistics-costs/:costId/void')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.operations.postTermCosts)
    void(@Param('purchaseOrderId') purchaseOrderId: string, @Param('costId') costId: string) {
        return this.service.void(purchaseOrderId, costId)
    }
}
