import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common'
import { TermPaymentRequestStatus } from '@prisma/client'
import type { Request } from 'express'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import {
    LinkDisbursementTransactionDto,
    PaymentPlanNoteDto,
    PaymentPlanReasonDto,
    PaymentPlanResubmitDto,
    SavePaymentPlanDto,
} from '../purchases/commercial-payments/dto/payment-plan.dto'
import { PaymentPlansService } from '../purchases/commercial-payments/payment-plans.service'

/**
 * Kế hoạch thanh toán cho đề nghị thanh toán đơn TE/TM: ngân hàng lập và gửi duyệt, giám đốc
 * duyệt đề nghị kèm kế hoạch, mua hàng xem tiến độ.
 */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('banking/payment-plans')
export class PaymentPlansController {
    constructor(private readonly service: PaymentPlansService) {}

    private actorId(req: Request) {
        return (req as any).user?.id as string | undefined
    }

    @Get()
    @RequirePermissions(PERMISSIONS.banking.view, PERMISSIONS.purchases.view, PERMISSIONS.purchases.approvePaymentRequest)
    list(@Query('status') status?: string) {
        const known = new Set<string>(Object.values(TermPaymentRequestStatus))
        const statuses = (status ?? '')
            .split(',')
            .map((value) => value.trim())
            .filter((value): value is TermPaymentRequestStatus => known.has(value))
        return this.service.list(statuses)
    }

    @Get(':requestId')
    @RequirePermissions(PERMISSIONS.banking.view, PERMISSIONS.purchases.view, PERMISSIONS.purchases.approvePaymentRequest)
    detail(@Param('requestId', ParseUUIDPipe) requestId: string) {
        return this.service.detail(requestId)
    }

    @Put(':requestId')
    @RequirePermissions(PERMISSIONS.banking.update)
    save(@Param('requestId', ParseUUIDPipe) requestId: string, @Body() dto: SavePaymentPlanDto, @Req() req: Request) {
        return this.service.save(requestId, dto, this.actorId(req))
    }

    @Post(':requestId/submit')
    @RequirePermissions(PERMISSIONS.banking.update)
    submit(@Param('requestId', ParseUUIDPipe) requestId: string, @Req() req: Request) {
        return this.service.submit(requestId, this.actorId(req))
    }

    @Post(':requestId/approve')
    @RequirePermissions(PERMISSIONS.purchases.approvePaymentRequest)
    approve(@Param('requestId', ParseUUIDPipe) requestId: string, @Body() dto: PaymentPlanNoteDto, @Req() req: Request) {
        return this.service.decide(requestId, true, dto.note, this.actorId(req))
    }

    @Post(':requestId/reject')
    @RequirePermissions(PERMISSIONS.purchases.approvePaymentRequest)
    reject(@Param('requestId', ParseUUIDPipe) requestId: string, @Body() dto: PaymentPlanReasonDto, @Req() req: Request) {
        return this.service.decide(requestId, false, dto.reason, this.actorId(req))
    }

    @Post(':requestId/revise')
    @RequirePermissions(PERMISSIONS.banking.update)
    revise(@Param('requestId', ParseUUIDPipe) requestId: string, @Body() dto: PaymentPlanReasonDto, @Req() req: Request) {
        return this.service.revise(requestId, dto.reason, this.actorId(req))
    }

    @Post(':requestId/return')
    @RequirePermissions(PERMISSIONS.banking.update)
    returnToPurchasing(@Param('requestId', ParseUUIDPipe) requestId: string, @Body() dto: PaymentPlanReasonDto, @Req() req: Request) {
        return this.service.returnToPurchasing(requestId, dto.reason, this.actorId(req))
    }

    @Post(':requestId/cancel')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.purchases.cancel, PERMISSIONS.banking.update)
    cancel(@Param('requestId', ParseUUIDPipe) requestId: string, @Body() dto: PaymentPlanReasonDto, @Req() req: Request) {
        return this.service.cancel(requestId, dto.reason, this.actorId(req))
    }

    @Post(':requestId/resubmit')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.purchases.create)
    resubmit(@Param('requestId', ParseUUIDPipe) requestId: string, @Body() dto: PaymentPlanResubmitDto, @Req() req: Request) {
        return this.service.resubmit(requestId, dto.note, this.actorId(req), dto.amountVnd)
    }

    @Post('lines/:lineId/disbursement')
    @RequirePermissions(PERMISSIONS.banking.update)
    linkDisbursement(@Param('lineId', ParseUUIDPipe) lineId: string, @Body() dto: LinkDisbursementTransactionDto, @Req() req: Request) {
        return this.service.linkDisbursement(lineId, dto.bankTransactionId, this.actorId(req))
    }

    @Delete('lines/:lineId/disbursement')
    @RequirePermissions(PERMISSIONS.banking.update)
    unlinkDisbursement(@Param('lineId', ParseUUIDPipe) lineId: string, @Req() req: Request) {
        return this.service.unlinkDisbursement(lineId, this.actorId(req))
    }
}
