import { Body, Controller, Get, Param, Post, Req } from '@nestjs/common'
import type { Request } from 'express'
import {
    CreateTermBankInstructionDto,
    CreateTermPaymentRequestDto,
    CreateTermSettlementAdjustmentDto,
    MatchTermBankInstructionDto,
    RecordTermSettlementRefundDto,
} from './dto/term-flow-documents.dto'
import { PurchaseTermFlowDocumentsService } from './purchase-term-flow-documents.service'

@Controller('purchase-terms')
export class PurchaseTermFlowDocumentsController {
    constructor(private readonly service: PurchaseTermFlowDocumentsService) {}

    @Post(':orderId/payment-request')
    createPaymentRequest(@Param('orderId') orderId: string, @Body() dto: CreateTermPaymentRequestDto) {
        return this.service.createPaymentRequest(orderId, dto)
    }

    @Post(':orderId/bank-instruction')
    createBankInstruction(@Param('orderId') orderId: string, @Body() dto: CreateTermBankInstructionDto) {
        return this.service.createBankInstruction(orderId, dto)
    }

    @Post(':orderId/bank-instruction/:instructionId/match')
    matchBankInstruction(@Param('orderId') orderId: string, @Param('instructionId') instructionId: string, @Body() dto: MatchTermBankInstructionDto) {
        return this.service.matchBankInstruction(orderId, instructionId, dto)
    }

    @Post(':orderId/settlement-adjustment')
    createSettlementAdjustment(@Param('orderId') orderId: string, @Body() dto: CreateTermSettlementAdjustmentDto) {
        return this.service.createSettlementAdjustment(orderId, dto)
    }

    @Post(':orderId/settlement-adjustment/:id/confirm')
    confirmSettlement(@Param('orderId') orderId: string, @Param('id') id: string, @Req() req: Request) {
        return this.service.confirmSettlement(orderId, id, (req as any).user?.id)
    }

    @Post(':orderId/settlement-adjustment/:id/cancel')
    cancelSettlement(@Param('orderId') orderId: string, @Param('id') id: string) {
        return this.service.cancelSettlement(orderId, id)
    }

    @Get(':orderId/settlement-adjustment/:id/refund-candidates')
    settlementRefundCandidates(@Param('orderId') orderId: string, @Param('id') id: string) {
        return this.service.settlementRefundCandidates(orderId, id)
    }

    @Post(':orderId/settlement-adjustment/:id/refund')
    recordSettlementRefund(@Param('orderId') orderId: string, @Param('id') id: string, @Body() dto: RecordTermSettlementRefundDto, @Req() req: Request) {
        return this.service.recordSettlementRefund(orderId, id, dto, (req as any).user?.id)
    }

    @Post(':orderId/settlement-adjustment/:id/refund/undo')
    unrecordSettlementRefund(@Param('orderId') orderId: string, @Param('id') id: string) {
        return this.service.unrecordSettlementRefund(orderId, id)
    }
}
