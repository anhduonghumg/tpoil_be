import { BadRequestException, Body, Controller, Param, Post, UploadedFile, UseInterceptors, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { FileInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import { CalculateTermPricingDto } from './dto/calculate-term-pricing.dto'
import { TermBossSheetDto } from './dto/boss-sheet.dto'
import { PurchaseTermPricingService } from './purchase-term-pricing.service'

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-terms')
export class PurchaseTermPricingController {
    constructor(private readonly service: PurchaseTermPricingService) {}

    @Post('pricing/import-preview')
    @RequirePermissions(PERMISSIONS.purchases.update)
    @UseInterceptors(
        FileInterceptor('file', {
            storage: memoryStorage(),
            limits: { fileSize: 8 * 1024 * 1024 },
        }),
    )
    importPricingSheetPreview(@UploadedFile() file: Express.Multer.File) {
        if (!file) {
            throw new BadRequestException('Vui lòng chọn file bảng giá')
        }

        return this.service.importPricingSheetPreview(file)
    }

    @Post(':orderId/pricing/estimate')
    @RequirePermissions(PERMISSIONS.purchases.update)
    createEstimate(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: CalculateTermPricingDto) {
        return this.service.createEstimate(orderId, dto)
    }

    @Post(':orderId/pricing/bill')
    @RequirePermissions(PERMISSIONS.purchases.update)
    createBillNormalize(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: CalculateTermPricingDto) {
        return this.service.createBillNormalize(orderId, dto)
    }

    @Post(':orderId/pricing/final')
    @RequirePermissions(PERMISSIONS.purchases.update)
    createFinal(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: CalculateTermPricingDto) {
        return this.service.createFinal(orderId, dto)
    }

    @Post(':orderId/pricing/boss-sheet')
    @RequirePermissions(PERMISSIONS.purchases.update)
    createBossSheetPricing(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: TermBossSheetDto) {
        return this.service.createBossSheet(orderId, dto)
    }
}
