import { Body, Controller, Get, Param, Post, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { GenerateTermOrderDocumentDto, PrintTermOrderDocumentsDto } from './dto/print-term-order-documents.dto'
import { PurchaseTermOrderDocumentsService } from './purchase-term-order-documents.service'

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-terms')
export class PurchaseTermOrderDocumentsController {
    constructor(private readonly service: PurchaseTermOrderDocumentsService) {}

    @Post(':orderId/order-document/generate')
    @RequirePermissions(PERMISSIONS.purchases.update)
    generate(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: GenerateTermOrderDocumentDto = {}) {
        return this.service.generate(orderId, dto)
    }

    /** Xem trước đơn theo mẫu của NCC (không lưu) để người lập sửa câu chữ trước khi lập. */
    @Post(':orderId/order-document/preview')
    @RequirePermissions(PERMISSIONS.purchases.view)
    preview(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: GenerateTermOrderDocumentDto = {}) {
        return this.service.preview(orderId, dto)
    }

    @Get(':orderId/order-document')
    @RequirePermissions(PERMISSIONS.purchases.view)
    detail(@Param('orderId', ParseUUIDPipe) orderId: string) {
        return this.service.detail(orderId)
    }

    @Post('order-documents/print')
    @RequirePermissions(PERMISSIONS.purchases.print, PERMISSIONS.purchases.update)
    printBatch(@Body() dto: PrintTermOrderDocumentsDto) {
        return this.service.printBatch(dto)
    }
}
