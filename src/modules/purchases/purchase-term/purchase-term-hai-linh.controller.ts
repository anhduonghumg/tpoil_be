import { Body, Controller, Get, Param, Patch, Post, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { HaiLinhFinalDto, UpdateTermPricingSetupDto } from './dto/term-hai-linh.dto'
import { PurchaseTermHaiLinhService } from './purchase-term-hai-linh.service'

/** Hải Linh: thông số phụ lục / giá đặt hàng, số liệu tàu và bảng chính thức theo công thức Hải Linh. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-terms')
export class PurchaseTermHaiLinhController {
    constructor(private readonly service: PurchaseTermHaiLinhService) {}

    @Get(':orderId/hai-linh')
    @RequirePermissions(PERMISSIONS.purchases.view)
    sheet(@Param('orderId', ParseUUIDPipe) orderId: string) {
        return this.service.getSheet(orderId)
    }

    @Patch(':orderId/pricing-setup')
    @RequirePermissions(PERMISSIONS.purchases.update)
    updateSetup(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: UpdateTermPricingSetupDto) {
        return this.service.updateSetup(orderId, dto)
    }

    /** Xem trước bảng chính thức Hải Linh theo số đang nhập (không lưu). Body rỗng = số đã lưu / mặc định. */
    @Post(':orderId/hai-linh/final/preview')
    @RequirePermissions(PERMISSIONS.purchases.view)
    previewFinal(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: HaiLinhFinalDto) {
        return this.service.previewFinal(orderId, dto)
    }

    /** Lưu bảng chính thức (mục 12) theo công thức Hải Linh: ghi bảng giá chuẩn + giá vốn các lô đã nhập. */
    @Post(':orderId/hai-linh/final')
    @RequirePermissions(PERMISSIONS.purchases.update)
    saveFinal(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: HaiLinhFinalDto) {
        return this.service.saveFinal(orderId, dto)
    }
}
