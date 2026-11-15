import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common'
import type { Request } from 'express'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import {
    OutgoingAutoMatchDto,
    OutgoingDoneQueryDto,
    OutgoingForTargetQueryDto,
    OutgoingMatchDto,
    OutgoingQueueQueryDto,
    OutgoingTargetsQueryDto,
    OutgoingUnmatchDto,
} from './dto/outgoing-match.dto'
import { OutgoingMatchService } from './outgoing-match.service'
import { PaymentQueueService } from './payment-queue.service'

/** Chi tiền (hàng đợi theo đợt chi) và khớp tiền ra trên sao kê với hồ sơ chi. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('banking')
export class OutgoingMatchController {
    constructor(
        private readonly outgoing: OutgoingMatchService,
        private readonly queue: PaymentQueueService,
    ) {}

    private actorId(req: Request) {
        return (req as any).user?.id as string | undefined
    }

    @Get('payment-queue')
    @RequirePermissions(PERMISSIONS.banking.view, PERMISSIONS.purchases.approvePaymentRequest)
    paymentQueue() {
        return this.queue.list()
    }

    @Get('outgoing/queue')
    @RequirePermissions(PERMISSIONS.banking.view)
    outgoingQueue(@Query() query: OutgoingQueueQueryDto) {
        return this.outgoing.queue(query)
    }

    @Get('outgoing/done')
    @RequirePermissions(PERMISSIONS.banking.view)
    outgoingDone(@Query() query: OutgoingDoneQueryDto) {
        return this.outgoing.done(query)
    }

    @Get('outgoing/for-target')
    @RequirePermissions(PERMISSIONS.banking.view)
    forTarget(@Query() query: OutgoingForTargetQueryDto) {
        return this.outgoing.transactionsFor(query.keys.split(',').map((key) => key.trim()).filter(Boolean))
    }

    @Post('outgoing/auto-match')
    @RequirePermissions(PERMISSIONS.banking.update)
    autoMatch(@Body() body: OutgoingAutoMatchDto, @Req() req: Request) {
        return this.outgoing.autoMatch(body.transactionIds, this.actorId(req))
    }

    @Get('transactions/:id/outgoing-targets')
    @RequirePermissions(PERMISSIONS.banking.view)
    targets(@Param('id', ParseUUIDPipe) id: string, @Query() query: OutgoingTargetsQueryDto) {
        return this.outgoing.targetsFor(id, query.keyword)
    }

    @Get('transactions/:id/outgoing-links')
    @RequirePermissions(PERMISSIONS.banking.view)
    links(@Param('id', ParseUUIDPipe) id: string) {
        return this.outgoing.links(id)
    }

    @Post('transactions/:id/outgoing-match')
    @RequirePermissions(PERMISSIONS.banking.update)
    match(@Param('id', ParseUUIDPipe) id: string, @Body() body: OutgoingMatchDto, @Req() req: Request) {
        return this.outgoing.match(id, body, this.actorId(req))
    }

    @Post('transactions/:id/outgoing-unmatch')
    @RequirePermissions(PERMISSIONS.banking.update)
    unmatch(@Param('id', ParseUUIDPipe) id: string, @Body() body: OutgoingUnmatchDto, @Req() req: Request) {
        return this.outgoing.unmatch(id, body.reason, this.actorId(req))
    }
}
