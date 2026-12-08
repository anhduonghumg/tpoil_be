import { Controller, Get, Query, UseGuards } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { ListSalesPaymentPlansQueryDto } from './dto/sales-payment-plan.dto'
import { SalesPaymentPlansService } from './sales-payment-plans.service'

/** Lịch thanh toán của các đơn lô đã duyệt — màn theo dõi của kế toán công nợ. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-payment-plans')
export class SalesPaymentPlansController {
    constructor(private readonly service: SalesPaymentPlansService) {}

    @Get()
    @RequirePermissions(PERMISSIONS.sales.receivableView)
    list(@Query() query: ListSalesPaymentPlansQueryDto) {
        return this.service.list(query)
    }
}
