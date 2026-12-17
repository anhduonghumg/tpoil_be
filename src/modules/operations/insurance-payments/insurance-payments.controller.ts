import { Body, Controller, Get, Param, Post, Put, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { CancelInsurancePaymentRequestDto, SaveInsurancePaymentRequestDto, SavePaymentPrintTemplateDto } from './insurance-payment.dto'
import { InsurancePaymentsService } from './insurance-payments.service'

/** Mua hàng hoặc vận hành lập đề nghị thanh toán phí bảo hiểm (cùng quyền làm việc tàu). */
const REQUESTER_PERMISSIONS = [PERMISSIONS.operations.charterManage, PERMISSIONS.purchases.update]

const actorOf = (req: Request) => {
    const r = req as any
    return { id: (r.user?.id ?? r.session?.auth?.userId ?? null) as string | null, permissions: (r.session?.auth?.permissions ?? []) as string[] }
}

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('operations')
export class InsurancePaymentsController {
    constructor(private readonly service: InsurancePaymentsService) {}

    @Get('charter-insurances/:id/payment-request')
    @RequirePermissions(...REQUESTER_PERMISSIONS, PERMISSIONS.operations.approvePaymentRequests, PERMISSIONS.banking.view)
    draft(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.draft(id, actorOf(req))
    }

    @Post('charter-insurances/:id/payment-request')
    @RequirePermissions(...REQUESTER_PERMISSIONS)
    create(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveInsurancePaymentRequestDto, @Req() req: Request) {
        return this.service.create(id, dto, actorOf(req).id)
    }

    @Put('charter-insurances/:id/payment-request')
    @RequirePermissions(...REQUESTER_PERMISSIONS)
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveInsurancePaymentRequestDto, @Req() req: Request) {
        return this.service.update(id, dto, actorOf(req).id)
    }

    @Post('charter-insurances/:id/payment-request/cancel')
    @RequirePermissions(...REQUESTER_PERMISSIONS)
    cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelInsurancePaymentRequestDto, @Req() req: Request) {
        return this.service.cancel(id, dto.reason, actorOf(req).id)
    }

    @Get('payment-request-templates/cargo-insurance')
    template() {
        return this.service.template()
    }

    @Put('payment-request-templates/cargo-insurance')
    @RequirePermissions(...REQUESTER_PERMISSIONS)
    saveTemplate(@Body() dto: SavePaymentPrintTemplateDto, @Req() req: Request) {
        return this.service.saveTemplate(dto.content, actorOf(req).id)
    }
}
