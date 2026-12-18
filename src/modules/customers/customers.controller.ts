import { Controller, Get, Post, Patch, Delete, Param, Body, Query, Req, UseInterceptors, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { CustomerListQueryDto } from './dto/customer-list-query.dto'
import { CreateCustomerDto } from './dto/create-customer.dto'
import { UpdateCustomerDto } from './dto/update-customer.dto'
import { BulkUpdateCustomersDto } from './dto/bulk-update-customers.dto'
import { paged, success } from 'src/common/http/http.response.util'
import { ModuleName } from 'src/common/decorators/module-name.decorator'
import { AuditInterceptor } from 'src/audit/audit.interceptor'
import { MODULE_CODES } from 'src/common/constants/modules'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { CustomersService } from './customers.service'
import { CustomerOverviewService } from './customer-overview.service'
import { ContractsService } from '../contracts/contracts.service'
import { AssignContractsToCustomerDto } from './dto/assign-contracts.dto'
import { CustomerSelectQueryDto } from './dto/customer-select-query.dto'
import { UpdateCustomerPurchaseDefaultsDto } from './dto/update-customer-purchase-defaults.dto'
import { PartyMerchantService } from './party-merchant.service'
import { SetMerchantRoleDto } from './dto/party-merchant.dto'
import {
    CreatePartyBankAccountDto,
    UpdatePartyBankAccountDto,
} from './dto/party-bank-account.dto'

const getReqId = (req: Request) => (req.headers['x-request-id'] as string) || (req as any).requestId

// PermissionsGuard
@UseGuards(LoggedInGuard)
@UseInterceptors(AuditInterceptor)
@ModuleName(MODULE_CODES.CUSTOMER)
@Controller('customers')
export class CustomersController {
    constructor(
        private readonly customersService: CustomersService,
        private readonly customerOverviewService: CustomerOverviewService,
        private readonly contractsService: ContractsService,
        private readonly merchants: PartyMerchantService,
    ) {}
    @Get()
    async list(@Req() req: Request, @Query() q: CustomerListQueryDto) {
        const rs = await this.customersService.list(q)
        return paged(rs.items, rs.page, rs.pageSize, rs.total, 'OK', getReqId(req))
    }

    @Post()
    async create(@Body() dto: CreateCustomerDto, @Req() req: Request) {
        const rs = await this.customersService.create(dto, ((req as any).session?.auth?.userId as string | undefined) ?? null)
        return success(rs, 'Created', 201, getReqId(req))
    }

    /** Sửa nhiều đối tác: Phân loại thương nhân và Phụ trách & Quản lý. Lỗi một đối tác thì không đối tác nào bị đổi. */
    @Post('bulk-update')
    async bulkUpdate(@Body() dto: BulkUpdateCustomersDto, @Req() req: Request) {
        const rs = await this.customersService.bulkUpdate(dto, ((req as any).session?.auth?.userId as string | undefined) ?? null)
        return success(rs, 'Updated', 200, getReqId(req))
    }

    @Get('select')
    async select(@Query() query: CustomerSelectQueryDto, @Req() req: Request) {
        const rs = await this.customersService.select(query)
        return success(rs, 'OK', 200, getReqId(req))
    }

    @Get('generate-code')
    async generateCode(@Req() req: Request) {
        const rs = await this.customersService.generateCode()
        return success(rs, 'ok', 200, getReqId(req))
    }

    @Get(':id')
    async findOne(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        const rs = await this.customersService.detail(id)
        return success(rs, 'OK', 200, getReqId(req))
    }

    /** Lịch sử người phụ trách (kinh doanh, kế toán, chứng từ, pháp chế) theo ngày áp dụng, mới nhất trước. */
    @Get(':id/owner-history')
    async ownerHistory(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        const rs = await this.customersService.ownerHistory(id)
        return success(rs, 'OK', 200, getReqId(req))
    }

    /** Hủy một dòng lịch sử người phụ trách nhập nhầm (bắt buộc lý do). */
    @Post(':id/owner-history/:changeId/cancel')
    async cancelOwnerChange(@Param('id', ParseUUIDPipe) id: string, @Param('changeId') changeId: string, @Body() body: { reason?: string }, @Req() req: Request) {
        const rs = await this.customersService.cancelOwnerChange(id, changeId, String(body?.reason ?? ''), ((req as any).session?.auth?.userId as string | undefined) ?? null)
        return success(rs, 'Cancelled', 200, getReqId(req))
    }

    @Patch(':id')
    async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCustomerDto, @Req() req: Request) {
        const rs = await this.customersService.update(id, dto, ((req as any).session?.auth?.userId as string | undefined) ?? null)
        return success(rs, 'Updated', 200, getReqId(req))
    }

    @Delete(':id')
    async remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        const rs = await this.customersService.remove(id)
        return success(rs, 'Deleted', 200, getReqId(req))
    }

    @Get(':id/purchase-defaults')
    getPurchaseDefaults(@Param('id', ParseUUIDPipe) id: string) {
        return this.customersService.getPurchaseDefaults(id)
    }

    @Patch(':id/purchase-defaults')
    updatePurchaseDefaults(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCustomerPurchaseDefaultsDto) {
        return this.customersService.updatePurchaseDefaults(id, dto)
    }

    // ---- Assign / Unassign Contracts ----

    @Post(':id/contracts/assign')
    async assignContracts(@Param('id', ParseUUIDPipe) customerId: string, @Body() dto: AssignContractsToCustomerDto, @Req() req: Request) {
        const rs = await this.contractsService.assignContractsToCustomer(customerId, dto)
        return success(rs, 'Created', 200, getReqId(req))
    }

    @Post(':id/contracts/unassign')
    async unassignContracts(@Param('id', ParseUUIDPipe) id: string, @Body() dto: { contractIds: string[] }, @Req() req: Request) {
        const rs = await this.contractsService.unassignContractsFromCustomer(id, dto.contractIds)
        return success(rs, 'Created', 200, getReqId(req))
    }

    // ---- Loại thương nhân xăng dầu ----

    /** Lịch sử phân loại: loại nào áp dụng từ khi nào đến khi nào. */
    @Get(':id/merchant-role')
    async merchantHistory(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        const rs = await this.merchants.merchantHistory(id)
        return success(rs, 'success', 200, getReqId(req))
    }

    /**
     * Đặt loại thương nhân từ một ngày. CUSTOMER/SUPPLIER được hệ thống tự đóng/mở kỳ
     * theo loại mới, nên không ai phải khai hai lần nữa.
     */
    @Patch(':id/merchant-role')
    async setMerchantRole(
        @Param('id', ParseUUIDPipe) id: string,
        @Body() dto: SetMerchantRoleDto,
        @Req() req: Request,
    ) {
        await this.merchants.setMerchantRole(
            id,
            dto.merchantRole ?? null,
            dto.effectiveFrom ? new Date(dto.effectiveFrom) : new Date(),
        )
        const rs = await this.merchants.merchantHistory(id)
        return success(rs, 'Đã cập nhật loại thương nhân', 200, getReqId(req))
    }

    // ---- Tài khoản ngân hàng ----

    /** Một đối tác có thể có nhiều tài khoản; đề nghị thanh toán chọn tài khoản thụ hưởng từ đây. */
    @Get(':id/bank-accounts')
    async listBankAccounts(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        const rs = await this.customersService.listBankAccounts(id)
        return success(rs, 'OK', 200, getReqId(req))
    }

    @Post(':id/bank-accounts')
    async createBankAccount(
        @Param('id', ParseUUIDPipe) id: string,
        @Body() dto: CreatePartyBankAccountDto,
        @Req() req: Request,
    ) {
        const rs = await this.customersService.createBankAccount(id, dto)
        return success(rs, 'Created', 201, getReqId(req))
    }

    @Patch(':id/bank-accounts/:accountId')
    async updateBankAccount(
        @Param('id', ParseUUIDPipe) id: string,
        @Param('accountId') accountId: string,
        @Body() dto: UpdatePartyBankAccountDto,
        @Req() req: Request,
    ) {
        const rs = await this.customersService.updateBankAccount(id, accountId, dto)
        return success(rs, 'Updated', 200, getReqId(req))
    }

    /** Tài khoản đã gắn đề nghị thanh toán chỉ được ngừng sử dụng chứ không xóa hẳn. */
    @Delete(':id/bank-accounts/:accountId')
    async removeBankAccount(
        @Param('id', ParseUUIDPipe) id: string,
        @Param('accountId') accountId: string,
        @Req() req: Request,
    ) {
        const rs = await this.customersService.removeBankAccount(id, accountId)
        return success(rs, rs.message, 200, getReqId(req))
    }

    // ---- Overview ----

    @Get(':id/overview')
    async getOverview(@Param('id', ParseUUIDPipe) customerId: string, @Req() req: Request) {
        const rs = await this.customerOverviewService.getOverview(customerId)
        return success(rs, 'success', 200, getReqId(req))
    }

    // Nút “Tạo tự động” (trả code hoặc ghi trực tiếp nếu có id)
    // @Post(':id/generate-code')
    // async genForId(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    //     const rs = await this.service.generateCode(id)
    //     return success(rs, 'OK', 200, getReqId(req))
    // }

    // @Post('generate-code')
    // async gen(@Req() req: Request) {
    //     const rs = await this.service.generateCode()
    //     return success(rs, 'OK', 200, getReqId(req))
    // }
}
