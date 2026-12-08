import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { ListGoodsOriginsQueryDto, UpsertGoodsOriginDto } from './dto/goods-origin.dto'
import { GoodsOriginsService } from './goods-origins.service'

/** Danh mục nguồn gốc hàng hóa (Mua hàng). */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('goods-origins')
export class GoodsOriginsController {
    constructor(private readonly service: GoodsOriginsService) {}

    @Get()
    @RequirePermissions(PERMISSIONS.purchases.view)
    list(@Query() query: ListGoodsOriginsQueryDto) {
        return this.service.list(query)
    }

    @Post()
    @RequirePermissions(PERMISSIONS.purchases.update)
    create(@Body() dto: UpsertGoodsOriginDto) {
        return this.service.create(dto)
    }

    @Patch(':id')
    @RequirePermissions(PERMISSIONS.purchases.update)
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertGoodsOriginDto) {
        return this.service.update(id, dto)
    }

    @Delete(':id')
    @RequirePermissions(PERMISSIONS.purchases.update)
    remove(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.remove(id)
    }
}
