import { Controller, Get, Query, UseGuards } from '@nestjs/common'
import { IsDateString, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesInvoiceRegisterService } from './sales-invoice-register.service'

export class SalesInvoiceRegisterQueryDto {
    @IsDateString()
    dateFrom!: string

    @IsDateString()
    dateTo!: string

    @IsOptional()
    @IsUUID()
    customerPartyId?: string

    @IsOptional()
    @IsUUID()
    productId?: string

    @IsOptional()
    @IsIn(['ISSUED', 'CANCELLED', 'ALL'])
    status?: 'ISSUED' | 'CANCELLED' | 'ALL'

    @IsOptional()
    @IsString()
    @MaxLength(40)
    taxRateName?: string

    @IsOptional()
    @IsString()
    @MaxLength(100)
    keyword?: string
}

/** Báo cáo bảng kê hóa đơn bán ra (đọc, không thay đổi dữ liệu). */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-invoice-register')
export class SalesInvoiceRegisterController {
    constructor(private readonly service: SalesInvoiceRegisterService) {}

    @Get()
    @RequirePermissions(PERMISSIONS.sales.invoiceView, PERMISSIONS.sales.invoiceIssue)
    list(@Query() query: SalesInvoiceRegisterQueryDto) {
        return this.service.list(query)
    }
}
