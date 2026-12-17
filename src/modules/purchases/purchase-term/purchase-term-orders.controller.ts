import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { CreateTermPurchaseOrderDto } from './dto/create-term-purchase-order.dto'
import { ListTermPurchaseOrdersQueryDto } from './dto/list-term-purchase-orders.query.dto'
import { UpdateTermPurchaseOrderDto } from './dto/update-term-purchase-order.dto'
import { PurchaseTermOrdersService } from './purchase-term-orders.service'
import { VcbFxService } from './vcb-fx.service'
import { VcbFxRatesService } from 'src/modules/vcb-fx-rates/vcb-fx-rates.service'
import { EnvironmentTaxesService } from 'src/modules/environment-taxes/environment-taxes.service'

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-terms')
export class PurchaseTermOrdersController {
    constructor(
        private readonly service: PurchaseTermOrdersService,
        private readonly vcbFxService: VcbFxService,
        private readonly vcbFxRatesService: VcbFxRatesService,
        private readonly environmentTaxesService: EnvironmentTaxesService,
    ) {}

    @Post()
    @RequirePermissions(PERMISSIONS.purchases.create)
    create(@Body() dto: CreateTermPurchaseOrderDto, @Req() req: Request) {
        return this.service.create(dto, (req as any).user?.id)
    }

    @Get()
    @RequirePermissions(PERMISSIONS.purchases.view)
    list(@Query() query: ListTermPurchaseOrdersQueryDto) {
        return this.service.list(query)
    }

    @Get('platts-average')
    @RequirePermissions(PERMISSIONS.purchases.view)
    getPlattsAverage(
        @Query('productId')
        productId: string,

        @Query('baseDate')
        baseDate: string,

        @Query('limit')
        limit?: string,

        @Query('after')
        after?: string,
    ) {
        return this.service.getPlattsAverage(productId, baseDate, limit ? Number(limit) : undefined, after ? Number(after) : 0)
    }

    @Get('vcb-fx-rate')
    @RequirePermissions(PERMISSIONS.purchases.view)
    async getVcbFx(
        @Query('date')
        date?: string,

        @Query('currencyCode')
        currencyCode?: string,
    ) {
        if (date) {
            return this.vcbFxRatesService.findForDate({
                date,
                bankCode: 'VCB',
                currencyCode,
            })
        }

        return this.vcbFxService.getUsdSellRate()
    }

    @Get('environment-tax')
    @RequirePermissions(PERMISSIONS.purchases.view)
    getEnvironmentTax(
        @Query('productId')
        productId: string,

        @Query('date')
        date: string,
    ) {
        return this.environmentTaxesService.lookup({ productId, date })
    }

    @Get('validate-contract')
    @RequirePermissions(PERMISSIONS.purchases.view)
    validateContract(
        @Query('supplierCustomerId')
        supplierCustomerId: string,

        @Query('orderDate')
        orderDate?: string,
    ) {
        return this.service.validateContract(supplierCustomerId, orderDate)
    }

    @Get(':id')
    @RequirePermissions(PERMISSIONS.purchases.view)
    detail(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.findById(id)
    }

    @Patch(':id')
    @RequirePermissions(PERMISSIONS.purchases.update)
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTermPurchaseOrderDto) {
        return this.service.update(id, dto)
    }

    @Post(':id/cancel')
    @RequirePermissions(PERMISSIONS.purchases.cancel)
    cancel(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.cancel(id)
    }

    @Get(':id/next-action')
    @RequirePermissions(PERMISSIONS.purchases.view)
    getNextAction(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.getNextAction(id)
    }

    @Post(':id/complete')
    @RequirePermissions(PERMISSIONS.purchases.update)
    complete(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.complete(id)
    }
}
