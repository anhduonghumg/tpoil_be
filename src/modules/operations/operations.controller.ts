import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req, Res, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { ShipCharterOrderStatus } from '@prisma/client'
import type { Request, Response } from 'express'
import type { ScopedActor } from 'src/modules/sales/sales-warehouse-scope.service'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import {
    AllocateExpectedInventoryDto,
    ChangeVehicleDispatchStatusDto,
    ChangeWarehouseTransferStatusDto,
    CreateExpectedInventoryDto,
    CreateAppendixFromOrderDto,
    CreateCharterOrderFromTermDto,
    ConfirmCharterOrderDto,
    CreateOperationalRoleDto,
    CreateShipOwnerDto,
    CreateVesselDocumentDto,
    CreateWarehouseReservationDto,
    PageQueryDto,
    ShipOwnerListQueryDto,
    ShipFreightRateLookupDto,
    UpsertCharterInsuranceDto,
    UpsertCharterInspectionDto,
    UpsertDriverDocumentDto,
    UpsertDriverDto,
    UpsertShipCharterAppendixDto,
    UpsertShipCharterContractDto,
    UpsertShipCharterOrderDto,
    UpsertShipFreightRateDto,
    UpsertShippingAgentDto,
    UpsertStorageRentalContractDto,
    UpsertSalesTransportActualDto,
    UpsertTransportVehicleSettingDto,
    UpsertVehicleFuelLogDto,
    UpsertVehicleMaintenanceExpenseDto,
    UpsertVehicleMonthlyFixedCostDto,
    UpsertVehicleDispatchDto,
    UpsertVehicleDocumentDto,
    UpsertVehicleDto,
    UpsertVesselDto,
    UpdateShipOwnerDto,
    UpdateVesselDocumentDto,
    UpdateVesselDto,
    VesselDocumentListQueryDto,
    VesselListQueryDto,
    UpsertWarehouseTransferDto,
    PostStorageTermCostDto,
    WarehouseOwnerType,
    WarehouseReservationStatus,
    DailyStockReportQueryDto,
    WarehouseTankDetailsQueryDto,
} from './dto/operations.dto'
import { OperationsDashboardService } from './operations-dashboard.service'
import { WarehouseDashboardService } from './warehouse-dashboard.service'
import { RoadOperationsService } from './road-operations.service'
import { ShipCharterService } from './ship-charter.service'
import { WarehouseOperationsService } from './warehouse-operations.service'
import { DailyStockReportService } from './daily-stock-report.service'
import { WarehouseTanksService } from './warehouse-tanks.service'
import { renderDailyStockReportWorkbook } from './daily-stock-report.workbook'

/**
 * Việc tàu của đơn (lệnh thuê tàu, tàu, bảo hiểm, giám định, đại lý): Vận hành làm, Mua hàng cũng được
 * tự nhập thông tin tàu. Hợp đồng/phụ lục với chủ tàu và bảng cước vẫn chỉ Vận hành.
 */
const SHIP_WORK_PERMISSIONS = [PERMISSIONS.operations.charterManage, PERMISSIONS.purchases.update]

function actorFrom(req: Request): ScopedActor {
    const auth = (req.session as any)?.auth
    return {
        userId: auth?.userId ?? (req as any).user?.id ?? null,
        permissions: auth?.permissions ?? [],
        scopes: auth?.scopes ?? [],
    }
}

@Controller('operations')
@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.operations.view)
export class OperationsController {
    constructor(
        private readonly dashboard: OperationsDashboardService,
        private readonly warehouseDashboard: WarehouseDashboardService,
        private readonly charter: ShipCharterService,
        private readonly warehouse: WarehouseOperationsService,
        private readonly road: RoadOperationsService,
        private readonly dailyStockReport: DailyStockReportService,
        private readonly tanks: WarehouseTanksService,
    ) {}

    @Get('dashboard')
    getDashboard() {
        return this.dashboard.get()
    }

    @Get('warehouse-dashboard')
    getWarehouseDashboard(@Query('warehouseId') warehouseId?: string) {
        return this.warehouseDashboard.get(warehouseId)
    }

    /** Bồn kho: mỗi kho một bồn, chia theo mặt hàng và trạng thái tồn. */
    @Get('warehouse-tanks')
    getWarehouseTanks() {
        return this.tanks.overview()
    }

    /** Lô, đơn, khách đứng sau con số trên một bồn. */
    @Get('warehouse-tanks/details')
    getWarehouseTankDetails(@Query() q: WarehouseTankDetailsQueryDto, @Req() req: Request) {
        return this.tanks.details({ ...q, permissions: actorFrom(req).permissions ?? [] })
    }

    /** Báo cáo tồn hằng ngày cho sếp — bản xem trước trên màn hình. */
    @Get('daily-stock-report')
    async getDailyStockReport(@Query() q: DailyStockReportQueryDto, @Req() req: Request) {
        const report = await this.dailyStockReport.build({ ...q, userId: actorFrom(req).userId })
        return this.dailyStockReport.summarize(report)
    }

    /** Báo cáo tồn hằng ngày — tổng hợp của khách/của mình và số dư từng khách. */
    @Get('daily-stock-report.xlsx')
    async exportDailyStockReport(@Query() q: DailyStockReportQueryDto, @Req() req: Request, @Res() res: Response) {
        const report = await this.dailyStockReport.build({ ...q, userId: actorFrom(req).userId })
        const buffer = await renderDailyStockReportWorkbook(report)
        const [year, month, day] = report.dateTo.split('-')
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename="bao-cao-ton-kho-${day}-${month}-${year}.xlsx"`)
        res.send(buffer)
    }

    @Get('ship-charters/dashboard')
    getShipCharterDashboard() {
        return this.charter.shipCharterDashboard()
    }

    @Get('partners')
    partners(@Query('role') role?: string, @Query('keyword') keyword?: string) {
        return this.charter.listPartners(role, keyword)
    }

    @Post('partners/roles')
    @RequirePermissions(PERMISSIONS.operations.managePartners)
    savePartnerRole(@Body() dto: CreateOperationalRoleDto) {
        return this.charter.savePartnerRole(dto)
    }

    @Get('ship-owners/select')
    shipOwnerSelect(@Query('keyword') keyword?: string) {
        return this.charter.shipOwnerSelect(keyword)
    }

    @Get('ship-owners')
    shipOwners(@Query() q: ShipOwnerListQueryDto) {
        return this.charter.listShipOwners(q)
    }

    @Get('ship-owners/:customerId')
    shipOwner(@Param('customerId') customerId: string) {
        return this.charter.shipOwner(customerId)
    }

    @Get('ship-owners/:customerId/vessels')
    shipOwnerVessels(@Param('customerId') customerId: string, @Query() q: VesselListQueryDto) {
        q.ownerCustomerId = customerId
        return this.charter.listVessels(q)
    }

    @Post('ship-owners')
    @RequirePermissions(PERMISSIONS.operations.managePartners)
    createShipOwner(@Body() dto: CreateShipOwnerDto) {
        return this.charter.createShipOwner(dto)
    }

    @Patch('ship-owners/:customerId')
    @RequirePermissions(PERMISSIONS.operations.managePartners)
    updateShipOwner(@Param('customerId') customerId: string, @Body() dto: UpdateShipOwnerDto) {
        return this.charter.updateShipOwner(customerId, dto)
    }

    @Get('vessels')
    vessels(@Query() q: VesselListQueryDto) {
        return this.charter.listVessels(q)
    }

    @Get('vessels/select')
    vesselSelect(@Query() q: VesselListQueryDto) {
        return this.charter.vesselSelect(q)
    }

    @Get('vessels/:id')
    vessel(@Param('id', ParseUUIDPipe) id: string) {
        return this.charter.vessel(id)
    }

    @Post('vessels')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    createVessel(@Body() dto: UpsertVesselDto) {
        return this.charter.createVessel(dto)
    }

    @Put('vessels/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    updateVessel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertVesselDto) {
        return this.charter.updateVessel(id, dto)
    }

    @Patch('vessels/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    patchVessel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateVesselDto) {
        return this.charter.updateVessel(id, dto)
    }

    @Get('vessels/:id/documents')
    vesselDocuments(@Param('id', ParseUUIDPipe) id: string, @Query() q: VesselDocumentListQueryDto) {
        return this.charter.listVesselDocuments(id, q)
    }

    @Post('vessels/:id/documents')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    createVesselDocument(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateVesselDocumentDto) {
        return this.charter.createVesselDocument(id, dto)
    }

    @Patch('vessel-documents/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    updateVesselDocument(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateVesselDocumentDto) {
        return this.charter.updateVesselDocument(id, dto)
    }

    @Get('vessels/:id/document-check')
    vesselDocumentCheck(@Param('id', ParseUUIDPipe) id: string) {
        return this.charter.vesselDocumentCheck(id)
    }

    @Get('charter-contracts')
    charterContracts(@Query() q: PageQueryDto) {
        return this.charter.listContracts(q)
    }

    @Get('charter-contracts/:id')
    charterContract(@Param('id', ParseUUIDPipe) id: string) {
        return this.charter.contract(id)
    }

    @Post('charter-contracts')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    createCharterContract(@Body() dto: UpsertShipCharterContractDto) {
        return this.charter.saveContract(dto)
    }

    @Put('charter-contracts/:id')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    updateCharterContract(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShipCharterContractDto) {
        return this.charter.saveContract(dto, id)
    }

    @Patch('charter-contracts/:id')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    patchCharterContract(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShipCharterContractDto) {
        return this.charter.saveContract(dto, id)
    }

    @Get('charter-appendices')
    charterAppendices(@Query() q: PageQueryDto & { contractId?: string }) {
        return this.charter.listAppendices(q)
    }

    @Get('charter-appendices/:id')
    charterAppendix(@Param('id', ParseUUIDPipe) id: string) {
        return this.charter.appendix(id)
    }

    @Post('charter-appendices')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    createCharterAppendix(@Body() dto: UpsertShipCharterAppendixDto) {
        return this.charter.saveAppendix(dto)
    }

    @Put('charter-appendices/:id')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    updateCharterAppendix(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShipCharterAppendixDto) {
        return this.charter.saveAppendix(dto, id)
    }

    @Patch('charter-appendices/:id')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    patchCharterAppendix(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShipCharterAppendixDto) {
        return this.charter.saveAppendix(dto, id)
    }

    @Get('charter-orders')
    charterOrders(@Query() q: PageQueryDto & { purchaseOrderId?: string }) {
        return this.charter.listOrders(q)
    }

    @Get('charter-orders/term-pending')
    pendingTermCharterOrders(@Query() q: PageQueryDto) {
        return this.charter.listPendingTermOrders(q)
    }

    @Get('charter-orders/:id')
    charterOrder(@Param('id', ParseUUIDPipe) id: string) {
        return this.charter.order(id)
    }

    @Post('charter-orders')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    createCharterOrder(@Body() dto: UpsertShipCharterOrderDto) {
        return this.charter.saveOrder(dto)
    }

    @Post('charter-orders/from-term/:purchaseOrderId')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    createCharterOrderFromTerm(
        @Param('purchaseOrderId') purchaseOrderId: string,
        @Body() dto: CreateCharterOrderFromTermDto,
    ) {
        return this.charter.createOrderFromTerm(purchaseOrderId, dto)
    }

    @Put('charter-orders/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    updateCharterOrder(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShipCharterOrderDto) {
        return this.charter.saveOrder(dto, id)
    }

    @Patch('charter-orders/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    patchCharterOrder(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShipCharterOrderDto) {
        return this.charter.saveOrder(dto, id)
    }

    @Post('charter-orders/:id/confirm')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    confirmCharterOrder(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ConfirmCharterOrderDto) {
        return this.charter.changeOrderStatus(id, ShipCharterOrderStatus.CONFIRMED, false)
    }

    @Post('charter-orders/:id/confirm-override')
    @RequirePermissions(PERMISSIONS.operations.overrideVesselDocuments)
    confirmCharterOrderWithOverride(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ConfirmCharterOrderDto) {
        return this.charter.changeOrderStatus(id, ShipCharterOrderStatus.CONFIRMED, dto.overrideDocumentCheck === true)
    }

    @Post('charter-orders/:id/create-appendix')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    createAppendixFromOrder(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateAppendixFromOrderDto) {
        return this.charter.createAppendixFromOrder(id, dto)
    }

    @Post('charter-orders/:id/cancel')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    cancelCharterOrder(@Param('id', ParseUUIDPipe) id: string) {
        return this.charter.changeOrderStatus(id, ShipCharterOrderStatus.CANCELLED)
    }

    @Patch('charter-orders/:id/status/:status')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    changeCharterStatus(@Param('id', ParseUUIDPipe) id: string, @Param('status') status: any) {
        return this.charter.changeOrderStatus(id, status)
    }

    @Post('charter-orders/:id/insurances')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    createInsurance(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertCharterInsuranceDto) {
        return this.charter.saveInsurance(id, dto)
    }

    @Get('charter-insurances')
    charterInsurances(@Query() q: PageQueryDto) {
        return this.charter.listInsurances(q)
    }

    @Put('charter-orders/:orderId/insurances/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    updateInsurance(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertCharterInsuranceDto) {
        return this.charter.saveInsurance(orderId, dto, id)
    }

    @Patch('charter-insurances/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    patchInsurance(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertCharterInsuranceDto) {
        return this.charter.saveInsuranceForExisting(id, dto)
    }

    @Post('charter-orders/:id/inspections')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    createInspection(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertCharterInspectionDto) {
        return this.charter.saveInspection(id, dto)
    }

    @Get('charter-inspections')
    charterInspections(@Query() q: PageQueryDto) {
        return this.charter.listInspections(q)
    }

    @Put('charter-orders/:orderId/inspections/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    updateInspection(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertCharterInspectionDto) {
        return this.charter.saveInspection(orderId, dto, id)
    }

    @Patch('charter-inspections/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    patchInspection(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertCharterInspectionDto) {
        return this.charter.saveInspectionForExisting(id, dto)
    }

    @Post('charter-orders/:id/agents')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    createAgent(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShippingAgentDto) {
        return this.charter.saveAgent(id, dto)
    }

    @Get('shipping-agent-registrations')
    shippingAgentRegistrations(@Query() q: PageQueryDto) {
        return this.charter.listAgentRegistrations(q)
    }

    @Put('charter-orders/:orderId/agents/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    updateAgent(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShippingAgentDto) {
        return this.charter.saveAgent(orderId, dto, id)
    }

    @Patch('shipping-agent-registrations/:id')
    @RequirePermissions(...SHIP_WORK_PERMISSIONS)
    patchAgent(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShippingAgentDto) {
        return this.charter.saveAgentForExisting(id, dto)
    }

    @Post('charter-orders/:id/post-term-costs')
    @RequirePermissions(PERMISSIONS.operations.postTermCosts)
    postTermCosts(@Param('id', ParseUUIDPipe) id: string) {
        return this.charter.postCostsToTerm(id)
    }

    @Get('freight-rates')
    freightRates(@Query() q: PageQueryDto) {
        return this.charter.listFreightRates(q)
    }

    @Get('freight-rates/lookup')
    lookupFreightRate(@Query() q: ShipFreightRateLookupDto) {
        return this.charter.lookupFreightRate(q)
    }

    @Post('freight-rates')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    createFreightRate(@Body() dto: UpsertShipFreightRateDto) {
        return this.charter.saveFreightRate(dto)
    }

    @Put('freight-rates/:id')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    updateFreightRate(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShipFreightRateDto) {
        return this.charter.saveFreightRate(dto, id)
    }

    @Patch('freight-rates/:id')
    @RequirePermissions(PERMISSIONS.operations.charterManage)
    patchFreightRate(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertShipFreightRateDto) {
        return this.charter.saveFreightRate(dto, id)
    }

    @Get('storage-contracts')
    storageContracts(@Query() q: PageQueryDto) {
        return this.warehouse.listStorageContracts(q)
    }

    @Get('storage-contracts/:id')
    storageContract(@Param('id', ParseUUIDPipe) id: string) {
        return this.warehouse.storageContract(id)
    }

    @Post('storage-contracts')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    createStorageContract(@Body() dto: UpsertStorageRentalContractDto) {
        return this.warehouse.saveStorageContract(dto)
    }

    @Put('storage-contracts/:id')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    updateStorageContract(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertStorageRentalContractDto) {
        return this.warehouse.saveStorageContract(dto, id)
    }

    @Post('storage-contracts/:id/post-term-cost')
    @RequirePermissions(PERMISSIONS.operations.postTermCosts)
    postStorageTermCost(@Param('id', ParseUUIDPipe) id: string, @Body() dto: PostStorageTermCostDto) {
        return this.warehouse.postStorageTermCost(id, dto)
    }

    @Get('warehouse/availability')
    availability(@Query() q: PageQueryDto & { supplierLocationId?: string; productId?: string; ownerType?: WarehouseOwnerType }) {
        return this.warehouse.listAvailability(q)
    }

    @Get('warehouse/matrix')
    matrix(@Query() q: PageQueryDto & { supplierLocationId?: string; productId?: string }) {
        return this.warehouse.inventoryMatrix(q)
    }

    @Get('warehouse/commercial-lots')
    commercialLotInventory(
        @Query() q: PageQueryDto & { supplierLocationId?: string; areaId?: string; productId?: string },
    ) {
        return this.warehouse.listCommercialLotInventory(q)
    }

    @Get('warehouse/customer-holds')
    customerHeldInventory(
        @Query()
        q: PageQueryDto & {
            supplierLocationId?: string
            customerPartyId?: string
            productId?: string
        },
    ) {
        return this.warehouse.listCustomerHeldInventory(q)
    }

    @Get('expected-inventory')
    expectedInventory(@Query() q: PageQueryDto) {
        return this.warehouse.listExpected(q)
    }

    @Post('expected-inventory')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    createExpectedInventory(@Body() dto: CreateExpectedInventoryDto) {
        return this.warehouse.createExpected(dto)
    }

    @Post('expected-inventory/:id/allocate')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    allocateExpected(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AllocateExpectedInventoryDto) {
        return this.warehouse.allocateExpected(id, dto)
    }

    @Patch('expected-inventory/:id/cancel')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    cancelExpected(@Param('id', ParseUUIDPipe) id: string) {
        return this.warehouse.cancelExpected(id)
    }

    @Get('warehouse-reservations')
    reservations(@Query() q: PageQueryDto) {
        return this.warehouse.listReservations(q)
    }

    @Post('warehouse-reservations')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    createReservation(@Body() dto: CreateWarehouseReservationDto, @Req() req: Request) {
        return this.warehouse.createReservation(dto, actorFrom(req))
    }

    @Patch('warehouse-reservations/:id/:status')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    changeReservation(
        @Param('id', ParseUUIDPipe) id: string,
        @Param('status') status: WarehouseReservationStatus,
        @Req() req: Request,
    ) {
        return this.warehouse.changeReservation(id, status, actorFrom(req))
    }

    @Get('warehouse-transfers')
    transfers(@Query() q: PageQueryDto) {
        return this.warehouse.listTransfers(q)
    }

    @Get('warehouse-transfers/:id')
    transfer(@Param('id', ParseUUIDPipe) id: string) {
        return this.warehouse.transfer(id)
    }

    @Post('warehouse-transfers')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    createTransfer(@Body() dto: UpsertWarehouseTransferDto, @Req() req: Request) {
        return this.warehouse.saveTransfer(dto, undefined, actorFrom(req))
    }

    @Put('warehouse-transfers/:id')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    updateTransfer(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertWarehouseTransferDto, @Req() req: Request) {
        return this.warehouse.saveTransfer(dto, id, actorFrom(req))
    }

    @Patch('warehouse-transfers/:id/status')
    @RequirePermissions(PERMISSIONS.operations.warehouseManage)
    changeTransferStatus(
        @Param('id', ParseUUIDPipe) id: string,
        @Body() dto: ChangeWarehouseTransferStatusDto,
        @Req() req: Request,
    ) {
        return this.warehouse.changeTransferStatus(id, dto.status, dto.actualArrivalDate, actorFrom(req))
    }

    @Get('vehicles')
    vehicles(@Query() q: PageQueryDto & { supplierCustomerId?: string; isActive?: string }) {
        return this.road.listVehicles(q)
    }

    @Get('vehicles/:id')
    vehicle(@Param('id', ParseUUIDPipe) id: string) {
        return this.road.vehicle(id)
    }

    @Post('vehicles')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    createVehicle(@Body() dto: UpsertVehicleDto) {
        return this.road.saveVehicle(dto)
    }

    @Put('vehicles/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    updateVehicle(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertVehicleDto) {
        return this.road.saveVehicle(dto, id)
    }

    @Post('vehicles/:id/documents')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    createVehicleDocument(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertVehicleDocumentDto) {
        return this.road.saveVehicleDocument(id, dto)
    }

    @Put('vehicles/:vehicleId/documents/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    updateVehicleDocument(
        @Param('vehicleId') vehicleId: string,
        @Param('id', ParseUUIDPipe) id: string,
        @Body() dto: UpsertVehicleDocumentDto,
    ) {
        return this.road.saveVehicleDocument(vehicleId, dto, id)
    }

    @Get('drivers')
    drivers(@Query() q: PageQueryDto & { supplierCustomerId?: string; isActive?: string }) {
        return this.road.listDrivers(q)
    }

    @Get('drivers/:id')
    driver(@Param('id', ParseUUIDPipe) id: string) {
        return this.road.driver(id)
    }

    @Post('drivers')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    createDriver(@Body() dto: UpsertDriverDto) {
        return this.road.saveDriver(dto)
    }

    @Put('drivers/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    updateDriver(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertDriverDto) {
        return this.road.saveDriver(dto, id)
    }

    @Post('drivers/:id/documents')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    createDriverDocument(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertDriverDocumentDto) {
        return this.road.saveDriverDocument(id, dto)
    }

    @Put('drivers/:driverId/documents/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    updateDriverDocument(@Param('driverId') driverId: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertDriverDocumentDto) {
        return this.road.saveDriverDocument(driverId, dto, id)
    }

    @Get('sales-transport-requests')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    salesTransportRequests(@Query() q: PageQueryDto) {
        return this.road.listSalesTransportRequests(q)
    }

    @Get('sales-transport-requests/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    salesTransportRequest(@Param('id', ParseUUIDPipe) id: string) {
        return this.road.salesTransportRequest(id)
    }

    @Patch('sales-transport-requests/:id/acknowledge')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    acknowledgeSalesTransportRequest(@Param('id', ParseUUIDPipe) id: string) {
        return this.road.acknowledgeSalesTransportRequest(id)
    }

    @Put('sales-transport-requests/:id/actual')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    saveSalesTransportActual(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertSalesTransportActualDto) {
        return this.road.saveSalesTransportActual(id, dto)
    }

    @Get('transport-vehicle-settings')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    transportVehicleSettings(@Query() q: PageQueryDto) {
        return this.road.listTransportVehicleSettings(q)
    }

    @Post('transport-vehicle-settings')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    createTransportVehicleSetting(@Body() dto: UpsertTransportVehicleSettingDto) {
        return this.road.saveTransportVehicleSetting(dto)
    }

    @Put('transport-vehicle-settings/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    updateTransportVehicleSetting(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertTransportVehicleSettingDto) {
        return this.road.saveTransportVehicleSetting(dto, id)
    }

    @Get('vehicle-fuel-logs')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    vehicleFuelLogs(@Query() q: PageQueryDto) {
        return this.road.listVehicleFuelLogs(q)
    }

    @Post('vehicle-fuel-logs')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    createVehicleFuelLog(@Body() dto: UpsertVehicleFuelLogDto) {
        return this.road.saveVehicleFuelLog(dto)
    }

    @Put('vehicle-fuel-logs/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    updateVehicleFuelLog(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertVehicleFuelLogDto) {
        return this.road.saveVehicleFuelLog(dto, id)
    }

    @Get('vehicle-maintenance-expenses')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    vehicleMaintenanceExpenses(@Query() q: PageQueryDto) {
        return this.road.listVehicleMaintenanceExpenses(q)
    }

    @Post('vehicle-maintenance-expenses')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    createVehicleMaintenanceExpense(@Body() dto: UpsertVehicleMaintenanceExpenseDto) {
        return this.road.saveVehicleMaintenanceExpense(dto)
    }

    @Put('vehicle-maintenance-expenses/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    updateVehicleMaintenanceExpense(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertVehicleMaintenanceExpenseDto) {
        return this.road.saveVehicleMaintenanceExpense(dto, id)
    }

    @Get('vehicle-monthly-fixed-costs')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    vehicleMonthlyFixedCosts(@Query() q: PageQueryDto) {
        return this.road.listVehicleMonthlyFixedCosts(q)
    }

    @Post('vehicle-monthly-fixed-costs')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    createVehicleMonthlyFixedCost(@Body() dto: UpsertVehicleMonthlyFixedCostDto) {
        return this.road.saveVehicleMonthlyFixedCost(dto)
    }

    @Put('vehicle-monthly-fixed-costs/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    updateVehicleMonthlyFixedCost(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertVehicleMonthlyFixedCostDto) {
        return this.road.saveVehicleMonthlyFixedCost(dto, id)
    }

    @Get('vehicle-efficiency-report')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    vehicleEfficiencyReport(@Query() q: PageQueryDto & { from?: string; to?: string; vehiclePlate?: string }) {
        return this.road.vehicleEfficiencyReport(q)
    }

    @Get('vehicle-dispatches')
    dispatches(@Query() q: PageQueryDto & { vehicleId?: string; driverId?: string; from?: string; to?: string }) {
        return this.road.listDispatches(q)
    }

    @Get('vehicle-dispatches/:id')
    dispatch(@Param('id', ParseUUIDPipe) id: string) {
        return this.road.dispatch(id)
    }

    @Post('vehicle-dispatches')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    createDispatch(@Body() dto: UpsertVehicleDispatchDto) {
        return this.road.saveDispatch(dto)
    }

    @Put('vehicle-dispatches/:id')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    updateDispatch(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpsertVehicleDispatchDto) {
        return this.road.saveDispatch(dto, id)
    }

    @Patch('vehicle-dispatches/:id/status')
    @RequirePermissions(PERMISSIONS.operations.roadManage)
    changeDispatchStatus(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ChangeVehicleDispatchStatusDto) {
        return this.road.changeDispatchStatus(id, dto.status, dto.at)
    }
}
