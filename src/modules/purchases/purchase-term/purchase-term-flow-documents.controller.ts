import { Body, Controller, Get, Param, Post, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import type { Request } from 'express'
import {
    CreateTermBankInstructionDto,
    CreateTermPaymentRequestDto,
    CreateTermSettlementAdjustmentDto,
    MatchTermBankInstructionDto,
    RecordTermSettlementRefundDto,
} from './dto/term-flow-documents.dto'
import { PurchaseTermFlowDocumentsService } from './purchase-term-flow-documents.service'

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('purchase-terms')
export class PurchaseTermFlowDocumentsController {
    constructor(private readonly service: PurchaseTermFlowDocumentsService) {}

    @Post(':orderId/payment-request')
    @RequirePermissions(PERMISSIONS.purchases.update)
    createPaymentRequest(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: CreateTermPaymentRequestDto) {
        return this.service.createPaymentRequest(orderId, dto)
    }

    @Post(':orderId/bank-instruction')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.banking.create)
    createBankInstruction(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: CreateTermBankInstructionDto) {
        return this.service.createBankInstruction(orderId, dto)
    }

    @Post(':orderId/bank-instruction/:instructionId/match')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.banking.update)
    matchBankInstruction(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('instructionId') instructionId: string, @Body() dto: MatchTermBankInstructionDto) {
        return this.service.matchBankInstruction(orderId, instructionId, dto)
    }

    @Post(':orderId/settlement-adjustment')
    @RequirePermissions(PERMISSIONS.purchases.update)
    createSettlementAdjustment(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: CreateTermSettlementAdjustmentDto) {
        return this.service.createSettlementAdjustment(orderId, dto)
    }

    @Post(':orderId/settlement-adjustment/:id/confirm')
    @RequirePermissions(PERMISSIONS.purchases.update)
    confirmSettlement(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.confirmSettlement(orderId, id, (req as any).user?.id)
    }

    @Post(':orderId/settlement-adjustment/:id/cancel')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.purchases.cancel)
    cancelSettlement(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('id', ParseUUIDPipe) id: string) {
        return this.service.cancelSettlement(orderId, id)
    }

    @Get(':orderId/settlement-adjustment/:id/refund-candidates')
    @RequirePermissions(PERMISSIONS.purchases.view, PERMISSIONS.banking.view)
    settlementRefundCandidates(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('id', ParseUUIDPipe) id: string) {
        return this.service.settlementRefundCandidates(orderId, id)
    }

    @Post(':orderId/settlement-adjustment/:id/refund')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.banking.update)
    recordSettlementRefund(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RecordTermSettlementRefundDto, @Req() req: Request) {
        return this.service.recordSettlementRefund(orderId, id, dto, (req as any).user?.id)
    }

    @Post(':orderId/settlement-adjustment/:id/refund/undo')
    @RequirePermissions(PERMISSIONS.purchases.update, PERMISSIONS.banking.update)
    unrecordSettlementRefund(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('id', ParseUUIDPipe) id: string) {
        return this.service.unrecordSettlementRefund(orderId, id)
    }
}
