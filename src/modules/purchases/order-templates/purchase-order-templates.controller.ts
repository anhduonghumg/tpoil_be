import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { ListPurchaseOrderTemplatesQueryDto, UpsertPurchaseOrderTemplateDto } from './dto/order-template.dto'
import { PurchaseOrderTemplatesService } from './purchase-order-templates.service'

/** Mẫu đơn đặt hàng gửi NCC (mỗi đối tác một mẫu). */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-order-templates')
export class PurchaseOrderTemplatesController {
    constructor(private readonly service: PurchaseOrderTemplatesService) {}

    @Get('meta')
    @RequirePermissions(PERMISSIONS.purchases.view)
    meta() {
        return this.service.meta()
    }

    @Get()
    @RequirePermissions(PERMISSIONS.purchases.view)
    list(@Query() q: ListPurchaseOrderTemplatesQueryDto) {
        return this.service.list(q)
    }

    @Get(':id')
    @RequirePermissions(PERMISSIONS.purchases.view)
    get(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.get(id)
    }

    @Post()
    @RequirePermissions(PERMISSIONS.purchases.update)
    create(@Body() dto: UpsertPurchaseOrderTemplateDto) {
        return this.service.create(dto)
    }

    @Patch(':id')
    @RequirePermissions(PERMISSIONS.purchases.update)
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertPurchaseOrderTemplateDto) {
        return this.service.update(id, dto)
    }

    @Delete(':id')
    @RequirePermissions(PERMISSIONS.purchases.update)
    remove(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.remove(id)
    }
}
