import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common'
import type { Response } from 'express'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SupplierPayablesService } from './supplier-payables.service'
import { SupplierPayablesQueryDto } from './supplier-payables.dto'
import { renderSupplierPayablesWorkbook } from './supplier-payables.workbook'

@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.purchases.view, PERMISSIONS.banking.view)
@Controller('supplier-payables-report')
export class SupplierPayablesController {
    constructor(private readonly service: SupplierPayablesService) {}

    @Get()
    get(@Query() query: SupplierPayablesQueryDto) {
        return this.service.build(query)
    }

    @Get('export.xlsx')
    async export(@Query() query: SupplierPayablesQueryDto, @Res() response: Response) {
        const workbook = await renderSupplierPayablesWorkbook(await this.service.build(query, true))
        response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        response.setHeader('Content-Disposition', `attachment; filename="cong-no-ncc-${query.dateFrom}-${query.dateTo}.xlsx"`)
        response.send(workbook)
    }
}
