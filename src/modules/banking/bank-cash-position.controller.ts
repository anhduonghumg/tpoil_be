import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { BankCashPositionService } from './bank-cash-position.service'

/** Báo cáo "Tiền tại ngân hàng": số dư từng tài khoản công ty và sổ chi tiết tài khoản. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('banking/cash-position')
export class BankCashPositionController {
    constructor(private readonly service: BankCashPositionService) {}

    @Get()
    @RequirePermissions(PERMISSIONS.banking.view)
    overview(@Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string, @Query('upcomingDays') upcomingDays?: string) {
        return this.service.overview({ fromDate, toDate, upcomingDays })
    }

    @Get(':bankAccountId/ledger')
    @RequirePermissions(PERMISSIONS.banking.view)
    ledger(@Param('bankAccountId', ParseUUIDPipe) bankAccountId: string, @Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
        return this.service.ledger(bankAccountId, { fromDate, toDate })
    }
}
