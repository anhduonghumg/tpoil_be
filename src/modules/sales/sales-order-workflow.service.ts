import { pricingMomentOf } from 'src/common/utils/date.utils'
import { BadRequestException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { SalesQuotaService } from './sales-quota.service'
import {
    ContractStatus,
    MasterStatus,
    PaymentTermType,
    Prisma,
    ReservationStatus,
    SalesApprovalStatus,
    SalesApprovalType,
    SalesInvoiceStatus,
    SalesLotInvoiceMode,
    SalesOrderKind,
    SalesOrderSupplySource,
    SalesOrderStatus,
} from '@prisma/client'
import { TRADING_CONTRACT_TYPE_WHERE } from 'src/modules/contracts/contract-type.constants'
import { createHash } from 'crypto'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import {
    purchaseForSalesOrderTaskTarget,
    salesApprovalTaskTargets,
    salesOrderFixTaskTarget,
    transportTaskTarget,
} from './sales-work-items'
import {
    PURCHASE_NOTIFICATION_EVENTS,
    SALES_NOTIFICATION_EVENTS,
} from 'src/modules/notifications/notification-events'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesOrderChecksService, SalesOrderCheckResult } from './sales-order-checks.service'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import { loadDefaultVat, PAYMENT_PLAN_LINE_SELECT, paymentPlanAmounts, paymentPlanOrderTotal } from './sales-payment-plan-amount'
import { SalesOrdersService } from './sales-orders.service'
import { SalesReservationService } from './sales-reservation.service'
import { SalesDeliveriesService } from './sales-deliveries.service'
import { SalesOrderStatusService } from './sales-order-status.service'
import { SalesLotService } from './sales-lot.service'
import { SalesWithdrawalsService } from './sales-withdrawals.service'
import { SalesHoldReallocationService } from './sales-hold-reallocation.service'
import { SalesDiscountService } from './sales-discount.service'
import { PartyMerchantService } from 'src/modules/customers/party-merchant.service'
import { CreateSalesOrderDto, UpdateSalesOrderDto } from './dto/sales-order.dto'
import { ScopeType } from '@prisma/client'

export type SalesActor = {
    userId: string | null
    permissions?: string[]
    scopes?: Array<{ type: ScopeType; scopeId?: string | null }>
}

export const APPROVAL_TYPE_LABELS: Record<SalesApprovalType, string> = {
    STANDARD: 'đơn bán',
    PRICE: 'giá/chiết khấu',
    CREDIT: 'công nợ',
    EXCEPTION: 'ngoại lệ',
}

export const APPROVAL_TYPE_PERMISSIONS: Record<SalesApprovalType, string> = {
    STANDARD: PERMISSIONS.sales.approveOrder,
    PRICE: PERMISSIONS.sales.approvePrice,
    CREDIT: PERMISSIONS.sales.approveCredit,
    EXCEPTION: PERMISSIONS.sales.approveException,
}

const WORKFLOW_KINDS: SalesOrderKind[] = [
    SalesOrderKind.SINGLE,
    SalesOrderKind.LOT,
    SalesOrderKind.DAY_TRADE,
]

type TransportLineInput = {
    transportFeeUnitPrice?: number | Prisma.Decimal | null
    isTransportFeeApplicable?: boolean | null
}

type TransportConfiguration = {
    hasTransportFee: boolean
    vehiclePlate: string | null
    driverName: string | null
}

/** Draft lifecycle + submit/recall/cancel for the internal SINGLE/LOT sales flow (spec v1.2 §4). */
@Injectable()
export class SalesOrderWorkflowService {
    private readonly logger = new Logger(SalesOrderWorkflowService.name)

    constructor(
        private readonly prisma: PrismaService,
        private readonly orders: SalesOrdersService,
        private readonly checks: SalesOrderChecksService,
        private readonly events: SalesWorkflowEventsService,
        private readonly reservations: SalesReservationService,
        private readonly deliveries: SalesDeliveriesService,
        private readonly orderStatus: SalesOrderStatusService,
        private readonly lots: SalesLotService,
        private readonly discounts: SalesDiscountService,
        private readonly merchants: PartyMerchantService,
        private readonly notificationOutbox: NotificationOutboxService,
        private readonly withdrawals: SalesWithdrawalsService,
        private readonly holdReallocations: SalesHoldReallocationService,
        private readonly quotas: SalesQuotaService,
    ) {}

    private assertInternalKind(kind: SalesOrderKind) {
        if (!WORKFLOW_KINDS.includes(kind)) {
            throw new BadRequestException({
                code: 'SALES_ORDER_KIND_NOT_INTERNAL',
                message: 'Loại đơn bán không hỗ trợ quy trình kiểm duyệt này.',
            })
        }
    }

    /**
     * A sale may only create an internal order when the customer has one valid
     * sales contract on the order date. Quick entry has no contract picker, so
     * the single applicable contract is attached automatically.
     */
    private async resolveContractForCreate(
        customerPartyId: string,
        orderDate: Date,
        requestedContractId?: string | null,
    ) {
        const where: Prisma.ContractWhereInput = {
            id: requestedContractId ?? undefined,
            customerId: customerPartyId,
            // Chiều bán do loại thương nhân quyết định, hợp đồng chỉ nói loại thỏa thuận.
            contractType: TRADING_CONTRACT_TYPE_WHERE,
            status: ContractStatus.Active,
            deletedAt: null,
            startDate: { lte: orderDate },
            endDate: { gte: orderDate },
        }
        const contracts = await this.prisma.contract.findMany({
            where,
            orderBy: { startDate: 'desc' },
            take: requestedContractId ? 1 : 2,
            select: { id: true, code: true },
        })

        if (!contracts.length) {
            throw new BadRequestException({
                code: requestedContractId ? 'SALES_CONTRACT_INVALID' : 'SALES_CONTRACT_REQUIRED',
                message: requestedContractId
                    ? 'Hợp đồng đã chọn không hợp lệ cho khách hàng hoặc ngày lập đơn.'
                    : 'Khách hàng chưa có hợp đồng bán đang hiệu lực. Không thể tạo đơn.',
                detail: { customerPartyId, orderDate: orderDate.toISOString() },
            })
        }
        if (!requestedContractId && contracts.length > 1) {
            throw new BadRequestException({
                code: 'SALES_CONTRACT_AMBIGUOUS',
                message: 'Khách hàng có nhiều hợp đồng bán cùng hiệu lực. Cần xử lý lại dữ liệu hợp đồng trước khi tạo đơn.',
                detail: { customerPartyId, contractCodes: contracts.map((contract) => contract.code) },
            })
        }
        return contracts[0].id
    }

    private resolveTransportConfiguration(
        dto: CreateSalesOrderDto | UpdateSalesOrderDto,
        kind: SalesOrderKind,
        lines: TransportLineInput[],
        fallback: Partial<TransportConfiguration> = {},
    ): TransportConfiguration {
        const feeLines = lines.filter((line) =>
            new Prisma.Decimal(line.transportFeeUnitPrice ?? 0).greaterThan(0),
        )
        const explicitCheckedWithoutFee = lines.some(
            (line) => line.isTransportFeeApplicable === true &&
                !new Prisma.Decimal(line.transportFeeUnitPrice ?? 0).greaterThan(0),
        )
        if (explicitCheckedWithoutFee) {
            throw new BadRequestException({
                code: 'TRANSPORT_FEE_LINE_RATE_REQUIRED',
                message: 'Dòng được tính cước phải có đơn giá cước lớn hơn 0.',
            })
        }

        const hasTransportFee = dto.hasTransportFee ?? (feeLines.length > 0)
        if (hasTransportFee !== (feeLines.length > 0)) {
            throw new BadRequestException({
                code: hasTransportFee ? 'TRANSPORT_FEE_LINE_REQUIRED' : 'TRANSPORT_FEE_FLAG_MISMATCH',
                message: hasTransportFee
                    ? 'Đơn có cước phải có ít nhất một dòng hàng có đơn giá cước lớn hơn 0.'
                    : 'Có đơn giá cước trên dòng hàng thì phải bật cờ đơn có cước vận chuyển.',
            })
        }
        if (hasTransportFee && kind === SalesOrderKind.LOT) {
            throw new BadRequestException({
                code: 'TRANSPORT_FEE_LOT_NOT_SUPPORTED',
                message: 'Giai đoạn này chỉ hỗ trợ cước vận chuyển cho đơn bán lẻ, không áp dụng đơn lô.',
            })
        }

        const vehiclePlate =
            dto.transportVehiclePlate?.trim() || fallback.vehiclePlate?.trim() || null
        const driverName = dto.transportDriverName?.trim() || fallback.driverName?.trim() || null
        if (hasTransportFee && (!vehiclePlate || !driverName)) {
            throw new BadRequestException({
                code: 'TRANSPORT_VEHICLE_DRIVER_REQUIRED',
                message: 'Đơn có cước vận chuyển phải có biển số xe và lái xe do Sale khai báo.',
            })
        }
        return { hasTransportFee, vehiclePlate, driverName }
    }

    private linesCreateInput(
        dto: CreateSalesOrderDto | UpdateSalesOrderDto,
        orderKind?: SalesOrderKind,
        transport?: TransportConfiguration,
    ) {
        return (dto.lines ?? []).map((line, index) => {
            // Các client cũ chỉ gửi discountAmount; coi đó là CK gốc để vẫn đọc được
            // đúng nghiệp vụ sau khi tách CK/CKDC.
            const discountBaseAmount = new Prisma.Decimal(
                line.discountBaseAmount ?? line.discountAmount ?? 0,
            )
            const discountAdjustmentAmount = new Prisma.Decimal(line.discountAdjustmentAmount ?? 0)
            const discountAmount = discountBaseAmount.plus(discountAdjustmentAmount)
            if (discountAmount.lessThan(0)) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_FINAL_DISCOUNT_NEGATIVE',
                    message: 'CK cuối không được nhỏ hơn 0.',
                })
            }

            const dayTradeWarehouseId =
                orderKind === SalesOrderKind.DAY_TRADE
                    ? (line.issueWarehouseId ?? line.receivingWarehouseId ?? null)
                    : null
            const transportFeeUnitPrice = new Prisma.Decimal(line.transportFeeUnitPrice ?? 0)
            return {
                lineNo: index + 1,
                productId: line.productId,
                // Đối ứng vẫn là đơn giao một lần. Cùng một kho vừa là nơi hàng mua về,
                // vừa là kho sẽ xuất cho khách sau khi hàng đối ứng được nhận.
                issueWarehouseId: dayTradeWarehouseId ?? line.issueWarehouseId ?? null,
                receivingWarehouseId:
                    orderKind === SalesOrderKind.DAY_TRADE
                        ? dayTradeWarehouseId
                        : (line.receivingWarehouseId ?? null),
                receivingWarehouseAreaId: line.receivingWarehouseAreaId ?? null,
                orderedActualQty: new Prisma.Decimal(line.orderedActualQty),
                orderedV15Qty: line.orderedV15Qty == null ? null : new Prisma.Decimal(line.orderedV15Qty),
                unitPrice: new Prisma.Decimal(line.unitPrice ?? 0),
                discountBaseAmount,
                discountAdjustmentAmount,
                discountAmount,
                supplySource: line.supplySource ?? SalesOrderSupplySource.TP,
                // Đơn đặt lô chỉ chốt hàng và điều khoản; xe/lái xe được khai ở từng phiếu rút.
                vehiclePlate:
                    orderKind === SalesOrderKind.LOT
                        ? null
                        : line.vehiclePlate?.trim() || transport?.vehiclePlate || null,
                driverName:
                    orderKind === SalesOrderKind.LOT
                        ? null
                        : line.driverName?.trim() || transport?.driverName || null,
                customerOrderRef:
                    orderKind === SalesOrderKind.LOT ? null : line.customerOrderRef?.trim() || null,
                isTransportFeeApplicable: transportFeeUnitPrice.greaterThan(0),
                transportFeeUnitPrice,
                taxRate: line.taxRate == null ? null : new Prisma.Decimal(line.taxRate),
                note: line.note?.trim() || null,
            }
        })
    }

    private paymentSchedule(
        dto: CreateSalesOrderDto | UpdateSalesOrderDto,
        orderDate: Date,
    ) {
        const termType = (dto.paymentTermType as PaymentTermType | undefined) ?? PaymentTermType.SAME_DAY
        if (termType === PaymentTermType.SAME_DAY) {
            if (dto.paymentPlans?.length) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_NOT_APPLICABLE',
                    message: 'Thanh toán trong ngày không được khai thêm lịch thanh toán.',
                })
            }
            return { paymentTermDays: null, plans: [] }
        }

        const sourcePlans = dto.paymentPlans?.length
            ? dto.paymentPlans
            : dto.paymentTermDays
              ? [
                    {
                        dueDate: new Date(orderDate.getTime() + dto.paymentTermDays * 86_400_000)
                            .toISOString()
                            .slice(0, 10),
                        percent: 100,
                    },
                ]
              : []
        if (!sourcePlans.length) {
            throw new BadRequestException({
                code: 'PAYMENT_PLAN_REQUIRED',
                message: 'Thanh toán theo lịch phải có ít nhất một đợt thanh toán.',
            })
        }

        let percentTotal = new Prisma.Decimal(0)
        let amountTotal = new Prisma.Decimal(0)
        let usesPercent = false
        let usesAmount = false
        const orderDay = new Date(`${orderDate.toISOString().slice(0, 10)}T00:00:00.000Z`)
        const plans = sourcePlans.map((plan, index) => {
            if (!plan.dueDate) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_DUE_DATE_REQUIRED',
                    message: `Đợt thanh toán ${index + 1} chưa có ngày thanh toán.`,
                })
            }
            const dueDate = new Date(`${plan.dueDate.slice(0, 10)}T00:00:00.000Z`)
            if (Number.isNaN(dueDate.getTime()) || dueDate < orderDay) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_DUE_DATE_INVALID',
                    message: `Ngày thanh toán đợt ${index + 1} không được trước ngày đặt hàng.`,
                })
            }

            const hasPercent = plan.percent != null
            const hasAmount = plan.amount != null
            if (hasPercent === hasAmount) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_VALUE_INVALID',
                    message: `Đợt thanh toán ${index + 1} phải nhập đúng một giá trị tỷ lệ hoặc số tiền.`,
                })
            }
            const percent = hasPercent ? new Prisma.Decimal(plan.percent!) : null
            const amount = hasAmount ? new Prisma.Decimal(plan.amount!) : null
            if ((percent && !percent.greaterThan(0)) || (amount && !amount.greaterThan(0))) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_VALUE_INVALID',
                    message: `Giá trị đợt thanh toán ${index + 1} phải lớn hơn 0.`,
                })
            }
            if (percent && percent.greaterThan(100)) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_PERCENT_INVALID',
                    message: `Tỷ lệ đợt thanh toán ${index + 1} không được lớn hơn 100%.`,
                })
            }
            if (percent) {
                usesPercent = true
                percentTotal = percentTotal.plus(percent)
            }
            if (amount) {
                usesAmount = true
                amountTotal = amountTotal.plus(amount)
            }
            return {
                dueDate,
                percent,
                amount,
                note: plan.note?.trim() || null,
                sortOrder: index,
            }
        })

        if (usesPercent && usesAmount) {
            throw new BadRequestException({
                code: 'PAYMENT_PLAN_MIXED_VALUE_TYPES',
                message: 'Một lịch thanh toán chỉ được dùng tỷ lệ hoặc số tiền, không trộn hai cách.',
            })
        }
        if (usesPercent && !percentTotal.equals(100)) {
            throw new BadRequestException({
                code: 'PAYMENT_PLAN_PERCENT_TOTAL_INVALID',
                message: `Tổng tỷ lệ lịch thanh toán phải bằng 100% (hiện tại ${percentTotal.toString()}%).`,
            })
        }
        if (usesAmount) {
            const orderTotal = (dto.lines ?? []).reduce((sum, line) => {
                const qty = new Prisma.Decimal(line.orderedActualQty ?? 0)
                const price = new Prisma.Decimal(line.unitPrice ?? 0)
                const discount = new Prisma.Decimal(
                    line.discountBaseAmount ?? line.discountAmount ?? 0,
                ).plus(line.discountAdjustmentAmount ?? 0)
                // CPVC không vào giá trị đơn (CK chốt là cuối cùng) — xem sales-order-amount.ts.
                return sum.plus(qty.mul(price.minus(discount)))
            }, new Prisma.Decimal(0))
            if (!amountTotal.equals(orderTotal)) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_AMOUNT_TOTAL_INVALID',
                    message: 'Tổng tiền các đợt thanh toán phải bằng giá trị đơn hàng.',
                })
            }
        }

        const paymentTermDays = Math.max(
            ...plans.map((plan) => Math.round((plan.dueDate.getTime() - orderDay.getTime()) / 86_400_000)),
        )
        return { paymentTermDays, plans }
    }

    /**
     * Pháp nhân bán không phải dữ liệu Sale nhập — kho xuất thuộc đúng một pháp
     * nhân nên hệ thống suy ra từ đó (spec v1.2 §8.1: một đơn = một pháp nhân).
     */
    private async resolveLegalEntityId(dto: CreateSalesOrderDto) {
        const warehouseIds = [
            ...new Set(
                (dto.lines ?? [])
                    .map((line) =>
                        dto.kind === SalesOrderKind.DAY_TRADE
                            ? (line.issueWarehouseId ?? line.receivingWarehouseId)
                            : line.issueWarehouseId,
                    )
                    .filter(Boolean),
            ),
        ] as string[]
        const areaIds = [
            ...new Set(
                (dto.lines ?? []).map((line) => line.receivingWarehouseAreaId).filter(Boolean),
            ),
        ] as string[]
        for (const [index, line] of (dto.lines ?? []).entries()) {
            const warehouseId =
                dto.kind === SalesOrderKind.DAY_TRADE
                    ? (line.issueWarehouseId ?? line.receivingWarehouseId)
                    : line.issueWarehouseId
            if (Boolean(warehouseId) === Boolean(line.receivingWarehouseAreaId)) {
                throw new BadRequestException({
                    code: 'RECEIVING_SCOPE_REQUIRED',
                    message: `Dòng ${index + 1} phải chọn đúng một kho nhận: khu vực hoặc kho cụ thể.`,
                })
            }
        }
        if (!warehouseIds.length && !areaIds.length) {
            throw new BadRequestException({
                code: 'ISSUE_WAREHOUSE_REQUIRED',
                message: 'Đơn bán nội bộ phải chọn kho nhận cho từng dòng.',
            })
        }
        const [warehouses, areas] = await Promise.all([
            this.prisma.warehouse.findMany({
                where: { id: { in: warehouseIds }, status: MasterStatus.ACTIVE },
                select: { id: true, legalEntityId: true },
            }),
            this.prisma.warehouseArea.findMany({
                where: { id: { in: areaIds }, status: MasterStatus.ACTIVE },
                select: {
                    id: true,
                    warehouses: {
                        where: { status: MasterStatus.ACTIVE, isOperationalWarehouse: true },
                        select: { legalEntityId: true },
                    },
                },
            }),
        ])
        if (warehouses.length !== warehouseIds.length) {
            throw new BadRequestException({
                code: 'ISSUE_WAREHOUSE_INVALID',
                message: 'Kho xuất không tồn tại hoặc không hoạt động.',
            })
        }
        if (areas.length !== areaIds.length || areas.some((area) => !area.warehouses.length)) {
            throw new BadRequestException({
                code: 'RECEIVING_WAREHOUSE_AREA_INVALID',
                message: 'Khu vực nhận không tồn tại hoặc chưa có kho vận hành.',
            })
        }
        const legalEntityIds = [
            ...new Set([
                ...warehouses.map((row) => row.legalEntityId),
                ...areas.flatMap((area) => area.warehouses.map((row) => row.legalEntityId)),
            ]),
        ]
        if (legalEntityIds.length > 1) {
            throw new BadRequestException({
                code: 'ISSUE_WAREHOUSE_LEGAL_ENTITY_MISMATCH',
                message: 'Các kho xuất thuộc nhiều pháp nhân khác nhau — phải tách thành nhiều đơn.',
            })
        }
        return legalEntityIds[0]
    }

    /**
     * `autoMerge`: đơn lẻ không cước nối thẳng vào nháp cùng khách, cùng ngày (xem
     * appendToDayDraft) thay vì thành nháp riêng chờ Sale gộp tay. Ô nhập nhanh bật cờ này.
     */
    async createInternal(
        dto: CreateSalesOrderDto,
        actor: SalesActor,
        options: { autoMerge?: boolean } = {},
    ) {
        const kind = dto.kind as SalesOrderKind
        this.assertInternalKind(kind)
        const legalEntityId = await this.resolveLegalEntityId(dto)
        const [customer, legalEntity] = await Promise.all([
            this.prisma.party.findUnique({
                where: { id: dto.customerPartyId },
                select: { id: true, name: true, salesOwnerEmpId: true },
            }),
            this.prisma.legalEntity.findUnique({
                where: { id: legalEntityId },
                select: { id: true, baseCurrency: true },
            }),
        ])
        if (!customer) throw new BadRequestException('CUSTOMER_NOT_FOUND')
        if (!legalEntity) throw new BadRequestException('LEGAL_ENTITY_NOT_FOUND')

        const orderDate = dto.orderDate ? new Date(dto.orderDate) : new Date()
        if (Number.isNaN(orderDate.getTime())) throw new BadRequestException('ORDER_DATE_INVALID')
        if (!dto.lines?.length) throw new BadRequestException('SALES_ORDER_LINES_REQUIRED')
        const transport = this.resolveTransportConfiguration(dto, kind, dto.lines)
        const contractId = await this.resolveContractForCreate(
            dto.customerPartyId,
            orderDate,
            dto.contractId,
        )
        const paymentSchedule = this.paymentSchedule(dto, orderDate)
        // Đơn lẻ nằm ở nháp cho Sale gom/gộp các "Đơn 1, 2, 3…" của khách rồi mới gửi
        // duyệt; đơn lô không cần gộp nên vẫn đi duyệt ngay như trước.
        const staysDraft = kind !== SalesOrderKind.LOT
        const lotOrderNo = staysDraft
            ? null
            : await this.orders.generateOrderNo(dto.customerPartyId, orderDate)

        const regroupable = kind === SalesOrderKind.SINGLE || kind === SalesOrderKind.DAY_TRADE
        let autoMerge: { mergedIntoOrderNo?: string; separateReason?: string } | undefined
        if (options.autoMerge && regroupable && transport.hasTransportFee) {
            autoMerge = { separateReason: 'Đơn có cước vận chuyển — để thành đơn riêng.' }
        }

        const created = await this.prisma.$transaction(async (tx) => {
            if (options.autoMerge && regroupable && !transport.hasTransportFee) {
                const appended = await this.appendToDayDraft(
                    tx,
                    {
                        customerPartyId: dto.customerPartyId,
                        orderDate,
                        kind,
                        legalEntityId: legalEntity.id,
                        contractId,
                        currency: legalEntity.baseCurrency || 'VND',
                        paymentTermType: (dto.paymentTermType as PaymentTermType) ?? PaymentTermType.SAME_DAY,
                        paymentTermDays: paymentSchedule.paymentTermDays,
                        plans: paymentSchedule.plans,
                        note: dto.note?.trim() || null,
                        lines: this.linesCreateInput(dto, kind, transport),
                    },
                    actor,
                )
                autoMerge = { mergedIntoOrderNo: appended.target?.orderNo, separateReason: appended.reason }
                if (appended.target) return { id: appended.target.id, status: SalesOrderStatus.DRAFT }
            }

            // Nháp chỉ có số tạm N<stt>; số BH chính thức cấp lúc gửi duyệt (xem submit).
            const draftNo = staysDraft ? await this.orders.generateDraftNo(tx) : null
            const order = await tx.salesOrder.create({
                data: {
                    legalEntityId: legalEntity.id,
                    orderNo: draftNo ?? lotOrderNo!,
                    draftNo,
                    customerPartyId: dto.customerPartyId,
                    kind,
                    status: SalesOrderStatus.DRAFT,
                    orderDate,
                    currency: legalEntity.baseCurrency || 'VND',
                    note: dto.note?.trim() || null,
                    hasTransportFee: transport.hasTransportFee,
                    transportVehiclePlate: transport.vehiclePlate,
                    transportDriverName: transport.driverName,
                    contractId,
                    // DB CHECK: chỉ đơn lô mới có trường này, và đơn lô thì bắt buộc có.
                    lotInvoiceMode:
                        kind === SalesOrderKind.LOT
                            ? ((dto.lotInvoiceMode as SalesLotInvoiceMode) ??
                              SalesLotInvoiceMode.ON_WITHDRAWAL)
                            : null,
                    paymentTermType: (dto.paymentTermType as PaymentTermType) ?? PaymentTermType.SAME_DAY,
                    paymentTermDays: paymentSchedule.paymentTermDays,
                    paymentPlans: paymentSchedule.plans.length
                        ? { create: paymentSchedule.plans }
                        : undefined,
                    createdById: actor.userId,
                    salesOwnerEmpId: customer.salesOwnerEmpId,
                    lines: { create: this.linesCreateInput(dto, kind, transport) },
                },
                select: { id: true, status: true },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: order.id,
                eventType: 'CREATE',
                toStatus: order.status,
                actorId: actor.userId,
                metadata: { kind },
            })
            return order
        })

        if (!staysDraft) await this.submitQuietly(created.id, actor)
        const detail = await this.orders.detail(created.id)
        return autoMerge ? { ...detail, autoMerge } : detail
    }

    /**
     * Khách gửi "Đơn 1, 2, 3…" theo từng xe, rải rác trong ngày. Đơn lẻ không cước nối
     * dòng vào nháp sẵn có của cùng khách, cùng ngày, cùng loại đơn và điều khoản — đúng
     * những điều kiện mà gộp tay (mergeDrafts) đòi hỏi — nên Sale chỉ còn phải tách khi cần.
     *
     * Không nhận vào: nháp có cước (mỗi đơn có cước là một đơn riêng), nháp Sale đã tách
     * riêng, nháp đã phát sinh chứng từ. Không có nháp hợp lệ thì trả lý do (nếu đáng báo)
     * để người gọi tạo nháp mới.
     */
    private async appendToDayDraft(
        tx: Prisma.TransactionClient,
        input: {
            customerPartyId: string
            orderDate: Date
            kind: SalesOrderKind
            legalEntityId: string
            contractId: string
            currency: string
            paymentTermType: PaymentTermType
            paymentTermDays: number | null
            plans: Array<{ dueDate: Date; percent: Prisma.Decimal | null; amount: Prisma.Decimal | null }>
            note: string | null
            lines: ReturnType<SalesOrderWorkflowService['linesCreateInput']>
        },
        actor: SalesActor,
    ): Promise<{ target?: { id: string; orderNo: string }; reason?: string }> {
        const day = input.orderDate.toISOString().slice(0, 10)
        // Hai Sale cùng lưu đơn cho một khách cùng lúc thì phải vào cùng một nháp.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sales-day-draft:${input.customerPartyId}:${day}`}))`

        const sameDay = await tx.salesOrder.findMany({
            where: {
                customerPartyId: input.customerPartyId,
                orderDate: new Date(`${day}T00:00:00.000Z`),
                kind: input.kind,
                status: { not: SalesOrderStatus.CANCELLED },
                mergedIntoOrderId: null,
            },
            include: {
                lines: { select: { lineNo: true } },
                paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
                _count: { select: this.draftHistoryCount() },
            },
            orderBy: { createdAt: 'asc' },
        })

        const openDrafts = sameDay
            .filter(
                (order) =>
                    order.status === SalesOrderStatus.DRAFT &&
                    !order.keepSeparate &&
                    !order.hasTransportFee &&
                    !Object.values(order._count).some((count) => count > 0),
            )
            // Giống gộp tay: ưu tiên đơn đã có số BH (kéo về nháp), rồi đến nháp cũ nhất.
            .sort((a, b) => Number(a.orderNo === a.draftNo) - Number(b.orderNo === b.draftNo))

        const signature = this.paymentPlanSignature(input.plans)
        const mismatchOf = (order: (typeof openDrafts)[number]) => {
            if (order.legalEntityId !== input.legalEntityId) return 'pháp nhân bán (kho thuộc công ty khác)'
            if (order.contractId !== input.contractId) return 'hợp đồng'
            if (order.currency !== input.currency) return 'loại tiền'
            if (
                input.plans.some((plan) => plan.amount != null) ||
                order.paymentPlans.some((plan) => plan.amount != null) ||
                order.paymentTermType !== input.paymentTermType ||
                order.paymentTermDays !== input.paymentTermDays ||
                this.paymentPlanSignature(order.paymentPlans) !== signature
            ) {
                return 'điều khoản thanh toán'
            }
            return null
        }

        const target = openDrafts.find((order) => !mismatchOf(order))
        if (!target) {
            if (openDrafts.length) {
                return {
                    reason: `Khác ${mismatchOf(openDrafts[0])} với nháp ${openDrafts[0].orderNo} — để nháp riêng.`,
                }
            }
            const submitted = sameDay.find(
                (order) => order.status !== SalesOrderStatus.DRAFT && !order.hasTransportFee,
            )
            return submitted
                ? { reason: `Khách đã có đơn ${submitted.orderNo} gửi duyệt trong ngày — đơn này để nháp riêng.` }
                : {}
        }

        // Ai vừa sửa/gửi duyệt nháp đó thì thôi nối, tạo nháp riêng cho chắc.
        const claimed = await tx.salesOrder.updateMany({
            where: { id: target.id, status: SalesOrderStatus.DRAFT, version: target.version },
            data: { version: { increment: 1 } },
        })
        if (!claimed.count) return { reason: `Nháp ${target.orderNo} vừa được sửa — đơn này để nháp riêng.` }

        const firstLineNo = Math.max(0, ...target.lines.map((line) => line.lineNo)) + 1
        await tx.salesOrderLine.createMany({
            data: input.lines.map((line, index) => ({
                ...line,
                lineNo: firstLineNo + index,
                salesOrderId: target.id,
            })),
        })
        const notes = [...new Set([target.note?.trim(), input.note].filter(Boolean))]
        if (input.note && input.note !== target.note?.trim()) {
            await tx.salesOrder.update({ where: { id: target.id }, data: { note: notes.join(' | ') } })
        }
        await this.events.record(tx, {
            entityType: 'SALES_ORDER',
            entityId: target.id,
            eventType: 'MERGE',
            fromStatus: SalesOrderStatus.DRAFT,
            toStatus: SalesOrderStatus.DRAFT,
            actorId: actor.userId,
            reason: 'Tự nối đơn lẻ cùng khách, cùng ngày',
            metadata: { autoMerged: true, addedLineNos: input.lines.map((_, index) => firstLineNo + index) },
        })
        return { target: { id: target.id, orderNo: target.orderNo } }
    }

    /**
     * Submitting must never lose an order that was already written. If it is not yet
     * submittable the order simply stays a draft for the author to finish.
     */
    private async submitQuietly(id: string, actor: SalesActor) {
        try {
            await this.submit(id, actor)
        } catch (error) {
            this.logger.warn(
                `Đơn ${id} chưa gửi kiểm duyệt được, giữ ở nháp: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            )
        }
    }

    async updateDraft(id: string, dto: UpdateSalesOrderDto, actor: SalesActor) {
        // An order waiting for review is still the author's to fix; editing it just
        // starts a fresh approval cycle rather than forcing a recall first.
        let wasPendingReview = false

        await this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id },
                select: {
                    id: true,
                    kind: true,
                    status: true,
                    version: true,
                    orderDate: true,
                    legalEntityId: true,
                    paymentTermType: true,
                    paymentTermDays: true,
                    hasTransportFee: true,
                    transportVehiclePlate: true,
                    transportDriverName: true,
                    lines: {
                        select: {
                            transportFeeUnitPrice: true,
                            isTransportFeeApplicable: true,
                        },
                    },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            this.assertInternalKind(order.kind)
            const editable: SalesOrderStatus[] = [
                SalesOrderStatus.DRAFT,
                SalesOrderStatus.REJECTED,
                SalesOrderStatus.PENDING_REVIEW,
            ]
            if (!editable.includes(order.status)) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_EDITABLE',
                    message: 'Chỉ sửa được đơn khi còn nháp, đang chờ duyệt hoặc bị từ chối.',
                })
            }
            wasPendingReview = order.status === SalesOrderStatus.PENDING_REVIEW
            if (wasPendingReview) {
                // Nội dung đơn đổi thì các yêu cầu duyệt của vòng cũ hết giá trị. Đóng ngay
                // tại đây — nếu lần gửi lại tự động bên dưới thất bại, đơn nằm ở nháp mà hàng
                // đợi duyệt không còn yêu cầu nào trỏ vào nó.
                await tx.salesApprovalRequest.updateMany({
                    where: { salesOrderId: id, status: SalesApprovalStatus.PENDING },
                    data: { status: SalesApprovalStatus.STALE },
                })
            }

            const data: Prisma.SalesOrderUpdateInput = {
                status: SalesOrderStatus.DRAFT,
                version: { increment: 1 },
            }
            const transport = this.resolveTransportConfiguration(
                dto,
                order.kind,
                dto.lines ?? order.lines,
                {
                    hasTransportFee: order.hasTransportFee,
                    vehiclePlate: order.transportVehiclePlate,
                    driverName: order.transportDriverName,
                },
            )
            data.hasTransportFee = transport.hasTransportFee
            data.transportVehiclePlate = transport.vehiclePlate
            data.transportDriverName = transport.driverName
            if (dto.orderDate !== undefined) {
                const orderDate = new Date(dto.orderDate)
                if (Number.isNaN(orderDate.getTime())) throw new BadRequestException('ORDER_DATE_INVALID')
                data.orderDate = orderDate
            }
            if (dto.note !== undefined) data.note = dto.note?.trim() || null
            if (dto.contractId !== undefined) {
                data.contract = dto.contractId
                    ? { connect: { id: dto.contractId } }
                    : { disconnect: true }
            }
            const rebuildPaymentSchedule =
                dto.paymentPlans !== undefined ||
                dto.paymentTermType !== undefined ||
                dto.paymentTermDays !== undefined
            if (rebuildPaymentSchedule) {
                const effectiveOrderDate = dto.orderDate ? new Date(dto.orderDate) : order.orderDate
                const schedule = this.paymentSchedule(
                    {
                        ...dto,
                        paymentTermType: dto.paymentTermType ?? order.paymentTermType,
                        paymentTermDays:
                            dto.paymentTermDays === undefined ? (order.paymentTermDays ?? undefined) : dto.paymentTermDays ?? undefined,
                    },
                    effectiveOrderDate,
                )
                data.paymentTermType =
                    (dto.paymentTermType as PaymentTermType | undefined) ?? order.paymentTermType
                data.paymentTermDays = schedule.paymentTermDays
                await tx.salesOrderPaymentPlan.deleteMany({ where: { salesOrderId: id } })
                if (schedule.plans.length) {
                    await tx.salesOrderPaymentPlan.createMany({
                        data: schedule.plans.map((plan) => ({ ...plan, salesOrderId: id })),
                    })
                }
            }
            if (dto.lotInvoiceMode !== undefined) {
                if (order.kind !== SalesOrderKind.LOT) {
                    throw new BadRequestException({
                        code: 'LOT_INVOICE_MODE_NOT_APPLICABLE',
                        message: 'Chỉ đơn lô mới chọn được cách xuất hóa đơn.',
                    })
                }
                data.lotInvoiceMode = dto.lotInvoiceMode as SalesLotInvoiceMode
            }

            await tx.salesOrder.update({ where: { id }, data })

            if (dto.lines) {
                if (!dto.lines.length) throw new BadRequestException('SALES_ORDER_LINES_REQUIRED')
                await tx.salesOrderLine.deleteMany({ where: { salesOrderId: id } })
                await tx.salesOrderLine.createMany({
                    data: this.linesCreateInput(dto, order.kind, transport).map((line) => ({
                        ...line,
                        salesOrderId: id,
                    })),
                })
            }

            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: id,
                eventType: 'UPDATE',
                fromStatus: order.status,
                toStatus: SalesOrderStatus.DRAFT,
                actorId: actor.userId,
                version: order.version + 1,
            })
        })

        // The edit dropped it back to draft; put it straight back under review so the
        // author never has to remember to resubmit.
        if (wasPendingReview) await this.submitQuietly(id, actor)
        return this.orders.detail(id)
    }

    async deleteDraft(id: string, actor: SalesActor) {
        await this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id },
                select: {
                    id: true,
                    kind: true,
                    status: true,
                    _count: { select: { approvalRequests: true } },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            this.assertInternalKind(order.kind)
            if (order.status !== SalesOrderStatus.DRAFT) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_DRAFT',
                    message: 'Chỉ xóa được đơn nháp.',
                })
            }
            if (order._count.approvalRequests > 0) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_HAS_HISTORY',
                    message: 'Đơn đã có lịch sử kiểm duyệt — hãy hủy đơn thay vì xóa.',
                })
            }
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: id,
                eventType: 'DELETE',
                fromStatus: order.status,
                actorId: actor.userId,
            })
            await tx.salesOrderLine.deleteMany({ where: { salesOrderId: id } })
            await tx.salesOrder.delete({ where: { id } })
        })
        return { success: true }
    }

    /**
     * CK cuối = CK gốc + CK điều chỉnh, không được âm và không vượt đơn giá (thành tiền âm).
     * Cùng luật với lúc người duyệt sửa CK trên hàng đợi duyệt.
     */
    private finalDiscountProblem(base: Prisma.Decimal, adjustment: Prisma.Decimal, unitPrice: Prisma.Decimal) {
        const final = base.plus(adjustment)
        if (final.isNegative()) return 'CK cuối không được âm — CK điều chỉnh giảm quá CK gốc.'
        if (final.greaterThan(unitPrice)) return 'CK cuối vượt đơn giá — thành tiền sẽ âm.'
        return null
    }

    /**
     * Sale sửa CK của một dòng đơn nháp ngay trên bảng Nháp — hay gặp khi nhập đơn cho
     * ngày mai rồi hôm sau mới chốt chiết khấu. Chỉ sửa đúng các ô CK, không dựng lại cả
     * đơn như `updateDraft`, nên id dòng và mọi thứ gắn vào dòng giữ nguyên.
     *
     * Chỉ đơn nháp: đơn chờ duyệt sửa CK ở hàng đợi duyệt, đơn đã duyệt phải thu hồi.
     */
    async adjustDraftLineDiscount(
        lineId: string,
        dto: { discountBaseAmount?: number; discountAdjustmentAmount?: number },
        actor: SalesActor,
    ) {
        if (dto.discountBaseAmount === undefined && dto.discountAdjustmentAmount === undefined) {
            throw new BadRequestException({
                code: 'DISCOUNT_NOTHING_TO_UPDATE',
                message: 'Chưa có chiết khấu nào để sửa.',
            })
        }
        const orderId = await this.prisma.$transaction(async (tx) => {
            const line = await tx.salesOrderLine.findUnique({
                where: { id: lineId },
                select: {
                    id: true,
                    lineNo: true,
                    unitPrice: true,
                    discountBaseAmount: true,
                    discountAdjustmentAmount: true,
                    salesOrder: { select: { id: true, orderNo: true, kind: true, status: true } },
                },
            })
            if (!line) throw new NotFoundException('SALES_ORDER_LINE_NOT_FOUND')
            this.assertInternalKind(line.salesOrder.kind)
            if (line.salesOrder.status !== SalesOrderStatus.DRAFT) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_DRAFT',
                    message: `Đơn ${line.salesOrder.orderNo} không còn là nháp nên không sửa chiết khấu ở đây được.`,
                })
            }

            const base =
                dto.discountBaseAmount === undefined
                    ? line.discountBaseAmount
                    : new Prisma.Decimal(dto.discountBaseAmount)
            const adjustment =
                dto.discountAdjustmentAmount === undefined
                    ? line.discountAdjustmentAmount
                    : new Prisma.Decimal(dto.discountAdjustmentAmount)
            const problem = this.finalDiscountProblem(base, adjustment, line.unitPrice)
            if (problem) throw new BadRequestException({ code: 'DISCOUNT_INVALID', message: problem })

            await tx.salesOrderLine.update({
                where: { id: lineId },
                data: {
                    discountBaseAmount: base,
                    discountAdjustmentAmount: adjustment,
                    discountAmount: base.plus(adjustment),
                },
            })
            await tx.salesOrder.update({
                where: { id: line.salesOrder.id },
                data: { version: { increment: 1 } },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: line.salesOrder.id,
                eventType: 'ADJUST_DISCOUNT',
                actorId: actor.userId,
                metadata: {
                    salesOrderLineId: lineId,
                    lineNo: line.lineNo,
                    discountBaseAmount: base.toString(),
                    discountAdjustmentAmount: adjustment.toString(),
                    discountAmount: base.plus(adjustment).toString(),
                },
            })
            return line.salesOrder.id
        })
        return this.orders.detail(orderId)
    }

    /**
     * Áp CK gốc theo bảng chiết khấu công bố có hiệu lực vào ngày đơn, cho các đơn nháp
     * đã chọn. CK điều chỉnh Sale đã nhập giữ nguyên.
     *
     * Mốc tra bảng giống form nhập đơn và bước gửi duyệt: đơn của hôm nay tra tại lúc bấm,
     * đơn ngày khác tra tại 00:00 đầu ngày đơn (giờ VN). CK riêng cho khách không nằm ở đây
     * mà ở CKDC (người duyệt chỉnh trên hàng đợi duyệt).
     *
     * Dòng không tra được CK (bảng chưa có kho × mặt hàng đó) hoặc CK cuối không hợp lệ thì
     * để nguyên và báo lại, không chặn các dòng khác.
     */
    async applyAnnouncedDiscounts(ids: string[], actor: SalesActor) {
        const uniqueIds = [...new Set(ids)]
        const now = new Date()
        const orders = await this.prisma.salesOrder.findMany({
            where: { id: { in: uniqueIds } },
            select: {
                id: true,
                orderNo: true,
                kind: true,
                status: true,
                orderDate: true,
                lines: {
                    orderBy: { lineNo: 'asc' },
                    select: {
                        id: true,
                        lineNo: true,
                        productId: true,
                        unitPrice: true,
                        receivingWarehouseId: true,
                        issueWarehouseId: true,
                        receivingWarehouseAreaId: true,
                        discountBaseAmount: true,
                        discountAdjustmentAmount: true,
                    },
                },
            },
        })

        // Dòng mới chốt tới khu vực: tra theo các kho trong khu vực, giống form nhập đơn.
        const areaIds = [
            ...new Set(
                orders.flatMap((order) =>
                    order.lines
                        .filter((line) => !line.receivingWarehouseId && !line.issueWarehouseId)
                        .map((line) => line.receivingWarehouseAreaId)
                        .filter((id): id is string => Boolean(id)),
                ),
            ),
        ]
        const areaWarehouses = areaIds.length
            ? await this.prisma.warehouse.findMany({
                  where: { areaId: { in: areaIds } },
                  select: { id: true, areaId: true },
                  orderBy: { code: 'asc' },
              })
            : []
        const warehousesOfLine = (line: (typeof orders)[number]['lines'][number]) => {
            const direct = line.receivingWarehouseId ?? line.issueWarehouseId
            if (direct) return [direct]
            return areaWarehouses
                .filter((warehouse) => warehouse.areaId === line.receivingWarehouseAreaId)
                .map((warehouse) => warehouse.id)
        }

        const skippedOrders: string[] = []
        const problems: Array<{ orderNo: string; lineNo: number; message: string }> = []
        let updatedLines = 0
        let updatedOrders = 0

        for (const order of orders) {
            if (order.status !== SalesOrderStatus.DRAFT || !WORKFLOW_KINDS.includes(order.kind)) {
                skippedOrders.push(order.orderNo)
                continue
            }
            // orderDate là cột DATE (nửa đêm UTC) nên toISOString().slice(0, 10) đúng là ngày đơn.
            // Cùng mốc với form nhập đơn và bước gửi duyệt: hôm nay = lúc này, ngày khác = đầu ngày.
            const at = pricingMomentOf(order.orderDate.toISOString().slice(0, 10), now)

            const pairs = order.lines.flatMap((line) =>
                warehousesOfLine(line).map((warehouseId) => ({ warehouseId, productId: line.productId })),
            )
            const announced = await this.discounts.resolveDiscounts(pairs, at)

            const changes: Array<{ lineId: string; lineNo: number; base: Prisma.Decimal }> = []
            for (const line of order.lines) {
                const found = warehousesOfLine(line)
                    .map((warehouseId) => announced.get(`${warehouseId}:${line.productId}`))
                    .find((value) => value != null)
                if (found == null) {
                    problems.push({
                        orderNo: order.orderNo,
                        lineNo: line.lineNo,
                        message: 'Bảng chiết khấu chưa có kho × mặt hàng này',
                    })
                    continue
                }
                if (found.equals(line.discountBaseAmount)) continue
                const problem = this.finalDiscountProblem(found, line.discountAdjustmentAmount, line.unitPrice)
                if (problem) {
                    problems.push({ orderNo: order.orderNo, lineNo: line.lineNo, message: problem })
                    continue
                }
                changes.push({ lineId: line.id, lineNo: line.lineNo, base: found })
            }
            if (!changes.length) continue

            const applied = await this.prisma.$transaction(async (tx) => {
                // Đơn có thể vừa được gửi duyệt ở máy khác — kiểm lại trước khi ghi.
                const current = await tx.salesOrder.findUnique({
                    where: { id: order.id },
                    select: { status: true },
                })
                if (current?.status !== SalesOrderStatus.DRAFT) return false
                for (const change of changes) {
                    const line = order.lines.find((row) => row.id === change.lineId)!
                    await tx.salesOrderLine.update({
                        where: { id: change.lineId },
                        data: {
                            discountBaseAmount: change.base,
                            discountAmount: change.base.plus(line.discountAdjustmentAmount),
                        },
                    })
                }
                await tx.salesOrder.update({
                    where: { id: order.id },
                    data: { version: { increment: 1 } },
                })
                await this.events.record(tx, {
                    entityType: 'SALES_ORDER',
                    entityId: order.id,
                    eventType: 'APPLY_ANNOUNCED_DISCOUNT',
                    actorId: actor.userId,
                    metadata: {
                        at: at.toISOString(),
                        lines: changes.map((change) => ({
                            salesOrderLineId: change.lineId,
                            lineNo: change.lineNo,
                            discountBaseAmount: change.base.toString(),
                        })),
                    },
                })
                return true
            })
            if (!applied) {
                skippedOrders.push(order.orderNo)
                continue
            }
            updatedOrders += 1
            updatedLines += changes.length
        }

        return { updatedOrders, updatedLines, skippedOrders, problems }
    }

    /**
     * Khách hay chia một lần đặt hàng thành "Đơn 1, 2, 3…" theo từng xe. Gộp các đơn nháp
     * đó thành một đơn: một lần duyệt, một hóa đơn; mỗi xe vẫn giữ BKS/lái xe trên dòng
     * của nó nên kho vẫn ra một lệnh xuất cho từng xe.
     *
     * Đơn đích giữ số của đơn cũ nhất (ưu tiên đơn đã có số BH). Các đơn còn lại chuyển
     * CANCELLED kèm `mergedIntoOrderId` — không xóa, để còn tra lại.
     */
    async mergeDrafts(ids: string[], actor: SalesActor) {
        const uniqueIds = [...new Set(ids)]
        if (uniqueIds.length < 2) {
            throw new BadRequestException({
                code: 'SALES_ORDER_MERGE_NEEDS_TWO',
                message: 'Chọn ít nhất hai đơn nháp để gộp.',
            })
        }

        const targetId = await this.prisma.$transaction(async (tx) => {
            const orders = await tx.salesOrder.findMany({
                where: { id: { in: uniqueIds } },
                include: {
                    lines: { orderBy: { lineNo: 'asc' } },
                    paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
                    _count: { select: this.draftHistoryCount() },
                },
            })
            if (orders.length !== uniqueIds.length) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            for (const order of orders) this.assertDraftRegroupable(order)

            const first = orders[0]
            const mismatch = (label: string) =>
                new BadRequestException({
                    code: 'SALES_ORDER_MERGE_MISMATCH',
                    message: `Không gộp được: các đơn khác ${label}.`,
                })
            const dayOf = (date: Date) => date.toISOString().slice(0, 10)
            for (const order of orders) {
                if (order.customerPartyId !== first.customerPartyId) throw mismatch('khách hàng')
                if (dayOf(order.orderDate) !== dayOf(first.orderDate)) throw mismatch('ngày đơn')
                if (order.kind !== first.kind) throw mismatch('loại đơn')
                if (order.legalEntityId !== first.legalEntityId) throw mismatch('pháp nhân bán')
                if (order.contractId !== first.contractId) throw mismatch('hợp đồng')
                if (order.currency !== first.currency) throw mismatch('loại tiền')
                // Lịch theo số tiền gắn với tổng tiền của từng đơn, cộng lại không ra lịch đúng.
                if (order.paymentPlans.some((plan) => plan.amount != null)) {
                    throw new BadRequestException({
                        code: 'SALES_ORDER_MERGE_AMOUNT_PLAN',
                        message: `Đơn ${order.orderNo} có lịch thanh toán theo số tiền — đổi sang tỷ lệ % trước khi gộp.`,
                    })
                }
                if (
                    order.paymentTermType !== first.paymentTermType ||
                    order.paymentTermDays !== first.paymentTermDays ||
                    this.paymentPlanSignature(order.paymentPlans) !==
                        this.paymentPlanSignature(first.paymentPlans)
                ) {
                    throw mismatch('điều khoản thanh toán')
                }
            }

            // Cước vận chuyển là một chuyến xe của công ty cho cả đơn (một yêu cầu xe).
            // Hai đơn có cước bằng hai xe khác nhau thì không thể thành một chuyến.
            const withTransport = orders.filter((order) => order.hasTransportFee)
            const transportKeys = new Set(
                withTransport.map((order) => `${order.transportVehiclePlate}|${order.transportDriverName}`),
            )
            if (transportKeys.size > 1) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_MERGE_TRANSPORT_CONFLICT',
                    message: 'Không gộp được: các đơn có cước vận chuyển bằng xe khác nhau.',
                })
            }

            const officialFirst = [...orders].sort((a, b) => {
                const aOfficial = a.orderNo !== a.draftNo ? 0 : 1
                const bOfficial = b.orderNo !== b.draftNo ? 0 : 1
                return aOfficial - bOfficial || a.createdAt.getTime() - b.createdAt.getTime()
            })
            const target = officialFirst[0]
            const sources = officialFirst.slice(1)
            const now = new Date()

            // Chiếm từng đơn theo version: ai vừa sửa/gửi duyệt đơn đó thì dừng cả lượt gộp.
            for (const order of orders) {
                const claimed = await tx.salesOrder.updateMany({
                    where: { id: order.id, status: SalesOrderStatus.DRAFT, version: order.version },
                    data: { version: { increment: 1 } },
                })
                if (!claimed.count) {
                    throw new BadRequestException({
                        code: 'SALES_ORDER_CHANGED',
                        message: `Đơn ${order.orderNo} vừa được thay đổi — tải lại rồi gộp lại.`,
                    })
                }
            }

            let nextLineNo = Math.max(0, ...target.lines.map((line) => line.lineNo)) + 1
            for (const source of sources) {
                for (const line of source.lines) {
                    await tx.salesOrderLine.update({
                        where: { id: line.id },
                        data: { salesOrderId: target.id, lineNo: nextLineNo++ },
                    })
                }
                await tx.salesOrderPaymentPlan.deleteMany({ where: { salesOrderId: source.id } })
                await tx.salesOrder.update({
                    where: { id: source.id },
                    data: {
                        status: SalesOrderStatus.CANCELLED,
                        mergedIntoOrderId: target.id,
                        cancelledAt: now,
                        cancelledById: actor.userId,
                    },
                })
                await this.events.record(tx, {
                    entityType: 'SALES_ORDER',
                    entityId: source.id,
                    eventType: 'MERGED_INTO',
                    fromStatus: SalesOrderStatus.DRAFT,
                    toStatus: SalesOrderStatus.CANCELLED,
                    actorId: actor.userId,
                    reason: `Gộp vào đơn ${target.orderNo}`,
                    metadata: { targetOrderId: target.id, targetOrderNo: target.orderNo },
                })
            }

            const notes = [...new Set(orders.map((order) => order.note?.trim()).filter(Boolean))]
            const transport = withTransport[0]
            await tx.salesOrder.update({
                where: { id: target.id },
                data: {
                    note: notes.length ? notes.join(' | ') : null,
                    hasTransportFee: Boolean(transport),
                    transportVehiclePlate: transport?.transportVehiclePlate ?? target.transportVehiclePlate,
                    transportDriverName: transport?.transportDriverName ?? target.transportDriverName,
                },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: target.id,
                eventType: 'MERGE',
                fromStatus: SalesOrderStatus.DRAFT,
                toStatus: SalesOrderStatus.DRAFT,
                actorId: actor.userId,
                metadata: {
                    mergedOrderIds: sources.map((order) => order.id),
                    mergedOrderNos: sources.map((order) => order.orderNo),
                },
            })
            return target.id
        })
        return this.orders.detail(targetId)
    }

    /**
     * Gộp nhầm thì tách lại: các dòng đã chọn sang một đơn nháp mới (số N mới). Đơn mới
     * chép điều khoản của đơn gốc; cước vận chuyển đi theo dòng có cước.
     */
    async splitDraft(id: string, lineIds: string[], actor: SalesActor) {
        const newId = await this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id },
                include: {
                    lines: { orderBy: { lineNo: 'asc' } },
                    paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
                    _count: { select: this.draftHistoryCount() },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            this.assertDraftRegroupable(order)

            const moving = new Set(lineIds)
            const moved = order.lines.filter((line) => moving.has(line.id))
            const kept = order.lines.filter((line) => !moving.has(line.id))
            if (moved.length !== moving.size) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_SPLIT_LINE_INVALID',
                    message: 'Có dòng hàng không thuộc đơn này.',
                })
            }
            if (!moved.length || !kept.length) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_SPLIT_NEEDS_BOTH_SIDES',
                    message: 'Chọn ít nhất một dòng để tách và phải còn lại ít nhất một dòng ở đơn gốc.',
                })
            }
            // Lịch trả theo số tiền phải khớp tổng tiền đơn — tách ra là cả hai bên lệch.
            if (order.paymentPlans.some((plan) => plan.amount != null)) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_SPLIT_AMOUNT_PLAN',
                    message: 'Đơn có lịch thanh toán theo số tiền — đổi lịch sang tỷ lệ % trước khi tách.',
                })
            }

            const claimed = await tx.salesOrder.updateMany({
                where: { id, status: SalesOrderStatus.DRAFT, version: order.version },
                data: { version: { increment: 1 } },
            })
            if (!claimed.count) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_CHANGED',
                    message: `Đơn ${order.orderNo} vừa được thay đổi — tải lại rồi tách lại.`,
                })
            }

            const hasFee = (lines: typeof order.lines) =>
                lines.some((line) => line.transportFeeUnitPrice.greaterThan(0))
            const draftNo = await this.orders.generateDraftNo(tx)
            const created = await tx.salesOrder.create({
                data: {
                    legalEntityId: order.legalEntityId,
                    orderNo: draftNo,
                    draftNo,
                    customerPartyId: order.customerPartyId,
                    kind: order.kind,
                    status: SalesOrderStatus.DRAFT,
                    orderDate: order.orderDate,
                    currency: order.currency,
                    note: order.note,
                    hasTransportFee: hasFee(moved),
                    transportVehiclePlate: hasFee(moved) ? order.transportVehiclePlate : null,
                    transportDriverName: hasFee(moved) ? order.transportDriverName : null,
                    contractId: order.contractId,
                    paymentTermType: order.paymentTermType,
                    paymentTermDays: order.paymentTermDays,
                    paymentPlans: order.paymentPlans.length
                        ? {
                              create: order.paymentPlans.map((plan) => ({
                                  dueDate: plan.dueDate,
                                  percent: plan.percent,
                                  amount: plan.amount,
                                  note: plan.note,
                                  sortOrder: plan.sortOrder,
                              })),
                          }
                        : undefined,
                    createdById: actor.userId,
                    salesOwnerEmpId: order.salesOwnerEmpId,
                    // Sale cố ý tách riêng: đơn nhập sau trong ngày không tự nối vào đây.
                    keepSeparate: true,
                },
                select: { id: true, orderNo: true },
            })

            for (const [index, line] of moved.entries()) {
                await tx.salesOrderLine.update({
                    where: { id: line.id },
                    data: { salesOrderId: created.id, lineNo: index + 1 },
                })
            }
            // Đánh lại số dòng đơn gốc qua một bước trung gian để không đụng khóa
            // duy nhất (salesOrderId, lineNo) khi dời số.
            for (const line of kept) {
                await tx.salesOrderLine.update({ where: { id: line.id }, data: { lineNo: line.lineNo + 100_000 } })
            }
            for (const [index, line] of kept.entries()) {
                await tx.salesOrderLine.update({ where: { id: line.id }, data: { lineNo: index + 1 } })
            }
            await tx.salesOrder.update({
                where: { id },
                data: {
                    hasTransportFee: hasFee(kept),
                    transportVehiclePlate: hasFee(kept) ? order.transportVehiclePlate : null,
                    transportDriverName: hasFee(kept) ? order.transportDriverName : null,
                },
            })

            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: id,
                eventType: 'SPLIT',
                fromStatus: SalesOrderStatus.DRAFT,
                toStatus: SalesOrderStatus.DRAFT,
                actorId: actor.userId,
                metadata: { newOrderId: created.id, newOrderNo: created.orderNo, lineIds: [...moving] },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: created.id,
                eventType: 'CREATE',
                toStatus: SalesOrderStatus.DRAFT,
                actorId: actor.userId,
                reason: `Tách từ đơn ${order.orderNo}`,
                metadata: { kind: order.kind, splitFromOrderId: id },
            })
            return created.id
        })
        return this.orders.detail(newId)
    }

    /**
     * Người duyệt nhập cước cho một dòng của đơn chờ duyệt đang chở bằng nhiều xe. Đơn có
     * cước là một chuyến xe riêng, nên các dòng của xe đó (cùng BKS) tách sang đơn mới mang
     * cước, đơn gốc giữ các xe còn lại. Nội dung cả hai đơn đã đổi nên cả hai gửi duyệt lại:
     * đơn gốc giữ số BH, đơn mới được cấp số BH mới.
     *
     * Trả null khi không cần tách (bỏ cước, hoặc cả đơn chỉ một xe) để người gọi sửa cước
     * tại chỗ như thường.
     */
    async splitPendingVehicleForTransport(lineId: string, transportFeeUnitPrice: number, actor: SalesActor) {
        const fee = new Prisma.Decimal(transportFeeUnitPrice)
        if (!fee.greaterThan(0)) return null

        const split = await this.prisma.$transaction(async (tx) => {
            const edited = await tx.salesOrderLine.findUnique({
                where: { id: lineId },
                select: { salesOrderId: true },
            })
            if (!edited) throw new NotFoundException('SALES_ORDER_LINE_NOT_FOUND')
            const order = await tx.salesOrder.findUnique({
                where: { id: edited.salesOrderId },
                include: {
                    lines: { orderBy: { lineNo: 'asc' } },
                    paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            if (order.status !== SalesOrderStatus.PENDING_REVIEW) return null
            if (order.kind !== SalesOrderKind.SINGLE && order.kind !== SalesOrderKind.DAY_TRADE) return null

            const vehicleOf = (line: { vehiclePlate: string | null }) =>
                (line.vehiclePlate ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
            const line = order.lines.find((row) => row.id === lineId)!
            const vehicle = vehicleOf(line)
            const moved = order.lines.filter((row) => vehicleOf(row) === vehicle)
            const kept = order.lines.filter((row) => vehicleOf(row) !== vehicle)
            if (!kept.length) return null

            if (!line.vehiclePlate?.trim() || !line.driverName?.trim()) {
                throw new BadRequestException({
                    code: 'TRANSPORT_VEHICLE_DRIVER_REQUIRED',
                    message: `Dòng ${line.lineNo} chưa có BKS/lái xe — không tách được thành chuyến có cước.`,
                })
            }
            if (order.paymentPlans.some((plan) => plan.amount != null)) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_SPLIT_AMOUNT_PLAN',
                    message: 'Đơn có lịch thanh toán theo số tiền — đổi lịch sang tỷ lệ % rồi mới thêm cước cho từng xe.',
                })
            }

            const claimed = await tx.salesOrder.updateMany({
                where: { id: order.id, status: SalesOrderStatus.PENDING_REVIEW, version: order.version },
                data: { version: { increment: 1 } },
            })
            if (!claimed.count) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_CHANGED',
                    message: `Đơn ${order.orderNo} vừa được thay đổi — tải lại rồi nhập cước lại.`,
                })
            }

            // Vòng duyệt cũ hết giá trị: đơn gốc mất bớt dòng, đơn mới cần duyệt riêng.
            await tx.salesApprovalRequest.updateMany({
                where: { salesOrderId: order.id, status: SalesApprovalStatus.PENDING },
                data: { status: SalesApprovalStatus.STALE },
            })

            const draftNo = await this.orders.generateDraftNo(tx)
            const created = await tx.salesOrder.create({
                data: {
                    legalEntityId: order.legalEntityId,
                    orderNo: draftNo,
                    draftNo,
                    customerPartyId: order.customerPartyId,
                    kind: order.kind,
                    status: SalesOrderStatus.DRAFT,
                    orderDate: order.orderDate,
                    currency: order.currency,
                    note: order.note,
                    hasTransportFee: true,
                    transportVehiclePlate: line.vehiclePlate!.trim(),
                    transportDriverName: line.driverName!.trim(),
                    contractId: order.contractId,
                    paymentTermType: order.paymentTermType,
                    paymentTermDays: order.paymentTermDays,
                    paymentPlans: order.paymentPlans.length
                        ? {
                              create: order.paymentPlans.map((plan) => ({
                                  dueDate: plan.dueDate,
                                  percent: plan.percent,
                                  amount: plan.amount,
                                  note: plan.note,
                                  sortOrder: plan.sortOrder,
                              })),
                          }
                        : undefined,
                    // Đơn vẫn của Sale đã nhập, không phải của người duyệt.
                    createdById: order.createdById,
                    salesOwnerEmpId: order.salesOwnerEmpId,
                    keepSeparate: true,
                },
                select: { id: true },
            })

            for (const [index, row] of moved.entries()) {
                await tx.salesOrderLine.update({
                    where: { id: row.id },
                    data: {
                        salesOrderId: created.id,
                        lineNo: index + 1,
                        ...(row.id === lineId
                            ? { transportFeeUnitPrice: fee, isTransportFeeApplicable: true }
                            : {}),
                    },
                })
            }
            // Hàng mượn đã lên kế hoạch cho các dòng này đi theo dòng sang đơn mới.
            await tx.salesHoldReallocation.updateMany({
                where: { recipientSalesOrderLineId: { in: moved.map((row) => row.id) }, status: 'PLANNED' },
                data: { recipientSalesOrderId: created.id },
            })
            for (const row of kept) {
                await tx.salesOrderLine.update({ where: { id: row.id }, data: { lineNo: row.lineNo + 100_000 } })
            }
            for (const [index, row] of kept.entries()) {
                await tx.salesOrderLine.update({ where: { id: row.id }, data: { lineNo: index + 1 } })
            }

            const keptFee = kept.some((row) => row.transportFeeUnitPrice.greaterThan(0))
            await tx.salesOrder.update({
                where: { id: order.id },
                data: {
                    status: SalesOrderStatus.DRAFT,
                    hasTransportFee: keptFee,
                    transportVehiclePlate: keptFee ? order.transportVehiclePlate : null,
                    transportDriverName: keptFee ? order.transportDriverName : null,
                },
            })

            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: order.id,
                eventType: 'SPLIT',
                fromStatus: SalesOrderStatus.PENDING_REVIEW,
                toStatus: SalesOrderStatus.DRAFT,
                actorId: actor.userId,
                reason: `Thêm cước cho xe ${line.vehiclePlate} — tách thành đơn riêng`,
                metadata: { newOrderId: created.id, lineIds: moved.map((row) => row.id), transport: true },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: created.id,
                eventType: 'CREATE',
                toStatus: SalesOrderStatus.DRAFT,
                actorId: actor.userId,
                reason: `Tách xe ${line.vehiclePlate} có cước từ đơn ${order.orderNo}`,
                metadata: { kind: order.kind, splitFromOrderId: order.id },
            })
            return { originalId: order.id, originalOrderNo: order.orderNo, newId: created.id, plate: line.vehiclePlate! }
        })
        if (!split) return null

        // Mỗi đơn gửi duyệt trong giao dịch riêng; đơn nào chưa gửi được thì nằm ở nháp.
        const resubmit = async (id: string) => {
            try {
                return (await this.submit(id, actor)).orderNo
            } catch (error) {
                this.logger.warn(
                    `Đơn ${id} tách xe có cước chưa gửi duyệt lại được: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                )
                return null
            }
        }
        const originalOrderNo = await resubmit(split.originalId)
        const newOrderNo = await resubmit(split.newId)
        return {
            plate: split.plate,
            originalOrderId: split.originalId,
            originalOrderNo: originalOrderNo ?? split.originalOrderNo,
            newOrderId: split.newId,
            newOrderNo,
            /** Đơn nào chưa gửi lại được thì đang nằm ở Nháp của Sale. */
            resubmitted: Boolean(originalOrderNo && newOrderNo),
        }
    }

    /**
     * Gửi duyệt nhiều đơn nháp. Lần lượt từng đơn, mỗi đơn một giao dịch: đơn vướng gì
     * thì nằm lại nháp kèm lý do, không kéo các đơn khác hỏng theo. Đi theo ngày đơn rồi
     * giờ tạo để số BH cấp ra đúng thứ tự Sale nhập.
     */
    async submitMany(ids: string[], actor: SalesActor) {
        const orders = await this.prisma.salesOrder.findMany({
            where: { id: { in: [...new Set(ids)] } },
            select: { id: true, orderNo: true },
            orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }],
        })
        const results: Array<{ id: string; draftNo: string; ok: boolean; orderNo?: string; message?: string }> = []
        for (const order of orders) {
            try {
                const submitted = await this.submit(order.id, actor)
                results.push({ id: order.id, draftNo: order.orderNo, ok: true, orderNo: submitted.orderNo })
            } catch (error) {
                const payload = error instanceof HttpException ? error.getResponse() : null
                const message =
                    payload && typeof payload === 'object' && typeof (payload as any).message === 'string'
                        ? ((payload as any).message as string)
                        : error instanceof Error
                          ? error.message
                          : 'Chưa gửi duyệt được.'
                results.push({ id: order.id, draftNo: order.orderNo, ok: false, message })
            }
        }
        return {
            results,
            submitted: results.filter((row) => row.ok).length,
            failed: results.filter((row) => !row.ok).length,
        }
    }

    /** Những gì đã phát sinh sau nháp — có thì đơn không còn là nháp thuần để gộp/tách. */
    private draftHistoryCount() {
        return {
            deliveries: true,
            invoices: true,
            purchaseOrders: true,
            adjustments: true,
            withdrawals: true,
            reservations: {
                where: {
                    status: {
                        in: [ReservationStatus.DRAFT, ReservationStatus.ACTIVE, ReservationStatus.PARTIALLY_RELEASED],
                    },
                },
            },
        } satisfies Prisma.SalesOrderCountOutputTypeSelect
    }

    private assertDraftRegroupable(order: {
        orderNo: string
        kind: SalesOrderKind
        status: SalesOrderStatus
        _count: Record<string, number>
    }) {
        if (order.status !== SalesOrderStatus.DRAFT) {
            throw new BadRequestException({
                code: 'SALES_ORDER_NOT_DRAFT',
                message: `Đơn ${order.orderNo} không còn là nháp — chỉ gộp/tách được đơn nháp.`,
            })
        }
        if (order.kind !== SalesOrderKind.SINGLE && order.kind !== SalesOrderKind.DAY_TRADE) {
            throw new BadRequestException({
                code: 'SALES_ORDER_KIND_NOT_REGROUPABLE',
                message: `Đơn ${order.orderNo}: chỉ gộp/tách được đơn lấy 1 lần hoặc đối ứng.`,
            })
        }
        if (Object.values(order._count).some((count) => count > 0)) {
            throw new BadRequestException({
                code: 'SALES_ORDER_HAS_DOWNSTREAM',
                message: `Đơn ${order.orderNo} đã phát sinh chứng từ (giữ hàng, xuất kho, hóa đơn…) — không gộp/tách được.`,
            })
        }
    }

    private paymentPlanSignature(
        plans: Array<{ dueDate: Date; percent: Prisma.Decimal | null; amount: Prisma.Decimal | null }>,
    ) {
        return plans
            .map((plan) => `${plan.dueDate.toISOString().slice(0, 10)}:${plan.percent?.toString() ?? ''}`)
            .join(',')
    }

    /** Snapshot of prices/terms/checks captured at submit (spec v1.2 §7.3). */
    private buildPolicySnapshot(
        order: {
            approvalCycle: number
            paymentTermType: PaymentTermType
            paymentTermDays: number | null
            contractId: string | null
            contract: { updatedAt: Date } | null
            lines: Array<{
                lineNo: number
                productId: string
                orderedActualQty: Prisma.Decimal
                unitPrice: Prisma.Decimal
                discountAmount: Prisma.Decimal
                taxRate: Prisma.Decimal | null
            }>
        },
        checkResult: SalesOrderCheckResult,
        cycle: number,
    ): Prisma.InputJsonObject {
        const payload = {
            approvalCycle: cycle,
            paymentTermType: order.paymentTermType,
            paymentTermDays: order.paymentTermDays,
            contractId: order.contractId,
            contractUpdatedAt: order.contract?.updatedAt?.toISOString() ?? null,
            lines: order.lines.map((line) => ({
                lineNo: line.lineNo,
                productId: line.productId,
                orderedActualQty: line.orderedActualQty.toString(),
                unitPrice: line.unitPrice.toString(),
                discountAmount: line.discountAmount.toString(),
                taxRate: line.taxRate?.toString() ?? null,
            })),
            checks: {
                orderValue: checkResult.orderValue,
                violations: checkResult.violations.map((violation) => ({
                    approvalType: violation.approvalType,
                    code: violation.code,
                    message: violation.message,
                })),
                warnings: checkResult.warnings.map((warning) => ({
                    code: warning.code,
                    message: warning.message,
                })),
            },
            capturedAt: new Date().toISOString(),
        }
        const policyHash = createHash('md5').update(JSON.stringify(payload)).digest('hex')
        return { ...payload, policyHash } as unknown as Prisma.InputJsonObject
    }

    private async validateSubmittable(
        tx: Prisma.TransactionClient,
        order: {
            id: string
            kind: SalesOrderKind
            legalEntityId: string
            customerPartyId: string
            orderDate: Date
            hasTransportFee: boolean
            transportVehiclePlate: string | null
            transportDriverName: string | null
            lines: Array<{
                lineNo: number
                productId: string
                issueWarehouseId: string | null
                receivingWarehouseAreaId: string | null
                unitPrice: Prisma.Decimal
                vehiclePlate: string | null
                driverName: string | null
                isTransportFeeApplicable: boolean
                transportFeeUnitPrice: Prisma.Decimal
            }>
        },
    ) {
        if (!order.lines.length) throw new BadRequestException('SALES_ORDER_LINES_REQUIRED')
        const transportFeeLines = order.lines.filter((line) => line.transportFeeUnitPrice.greaterThan(0))
        if (order.hasTransportFee !== (transportFeeLines.length > 0)) {
            throw new BadRequestException('TRANSPORT_FEE_FLAG_MISMATCH')
        }
        if (order.hasTransportFee && (!order.transportVehiclePlate || !order.transportDriverName)) {
            throw new BadRequestException('TRANSPORT_VEHICLE_DRIVER_REQUIRED')
        }
        for (const line of order.lines) {
            if (Boolean(line.issueWarehouseId) === Boolean(line.receivingWarehouseAreaId)) {
                throw new BadRequestException({
                    code: 'RECEIVING_SCOPE_REQUIRED',
                    message: `Dòng ${line.lineNo} phải chọn đúng một khu vực hoặc kho nhận cụ thể.`,
                })
            }
            if (!line.unitPrice.greaterThan(0)) {
                throw new BadRequestException({
                    code: 'UNIT_PRICE_REQUIRED',
                    message: `Dòng ${line.lineNo} chưa có giá bán.`,
                })
            }
            if (
                (order.kind === SalesOrderKind.SINGLE || order.kind === SalesOrderKind.DAY_TRADE) &&
                (!line.vehiclePlate || !line.driverName)
            ) {
                throw new BadRequestException({
                    code: 'VEHICLE_DRIVER_REQUIRED',
                    message: `Đơn lấy 1 lần: dòng ${line.lineNo} phải có BKS và lái xe.`,
                })
            }
        }
        const warehouseIds = [
            ...new Set(order.lines.map((line) => line.issueWarehouseId).filter(Boolean)),
        ] as string[]
        const areaIds = [
            ...new Set(order.lines.map((line) => line.receivingWarehouseAreaId).filter(Boolean)),
        ] as string[]
        const [warehouses, areas] = await Promise.all([
            tx.warehouse.findMany({
                where: { id: { in: warehouseIds } },
                select: { id: true, name: true, status: true, legalEntityId: true, areaId: true },
            }),
            tx.warehouseArea.findMany({
                where: { id: { in: areaIds }, status: MasterStatus.ACTIVE },
                select: {
                    id: true,
                    name: true,
                    warehouses: {
                        where: {
                            status: MasterStatus.ACTIVE,
                            isOperationalWarehouse: true,
                            legalEntityId: order.legalEntityId,
                        },
                        select: { id: true, name: true, legalEntityId: true },
                    },
                },
            }),
        ])
        const byId = new Map(warehouses.map((row) => [row.id, row]))
        const areaById = new Map(areas.map((row) => [row.id, row]))
        for (const warehouseId of warehouseIds) {
            const warehouse = byId.get(warehouseId)
            if (!warehouse || warehouse.status !== MasterStatus.ACTIVE) {
                throw new BadRequestException({
                    code: 'ISSUE_WAREHOUSE_INVALID',
                    message: 'Kho nhận không tồn tại hoặc không hoạt động.',
                })
            }
            // Spec v1.2 §8.1 (review 8.1): one order = one invoice = one legal entity.
            if (warehouse.legalEntityId !== order.legalEntityId) {
                throw new BadRequestException({
                    code: 'ISSUE_WAREHOUSE_LEGAL_ENTITY_MISMATCH',
                    message: `Kho ${warehouse.name} không thuộc pháp nhân của đơn bán.`,
                })
            }
            if (!warehouse.areaId) {
                throw new BadRequestException({
                    code: 'RECEIVING_WAREHOUSE_AREA_REQUIRED',
                    message: `Kho nhận ${warehouse.name} chưa được gán khu vực.`,
                    detail: { warehouseId },
                })
            }
        }
        for (const areaId of areaIds) {
            const area = areaById.get(areaId)
            if (!area?.warehouses.length) {
                throw new BadRequestException({
                    code: 'RECEIVING_WAREHOUSE_AREA_INVALID',
                    message: `Khu vực nhận ${area?.name ?? ''} chưa có kho vận hành phù hợp với pháp nhân của đơn.`,
                    detail: { areaId },
                })
            }
        }

        // Chỉ bán cho TNPP (mua bán hai chiều) và TNDL (chỉ bán cho họ). Xét theo phân
        // loại TẠI NGÀY ĐƠN, vì một đối tác có thể đổi loại theo thời gian.
        await this.merchants.assertCanTrade(order.customerPartyId, 'SELL', order.orderDate, tx)
    }

    async submit(id: string, actor: SalesActor) {
        const result = await this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id },
                include: {
                    customer: { select: { id: true, name: true } },
                    contract: { select: { updatedAt: true } },
                    lines: true,
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            this.assertInternalKind(order.kind)
            if (order.status !== SalesOrderStatus.DRAFT) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_SUBMITTABLE',
                    message: 'Chỉ gửi kiểm duyệt được từ trạng thái nháp.',
                })
            }
            await this.validateSubmittable(tx, order)

            const cycle = order.approvalCycle + 1
            // Resubmission after recall/reject: anything still pending from older cycles is stale.
            await tx.salesApprovalRequest.updateMany({
                where: { salesOrderId: id, status: SalesApprovalStatus.PENDING },
                data: { status: SalesApprovalStatus.STALE },
            })

            const checkResult = await this.checks.run(tx, id)
            // Nháp lần đầu gửi đi thì cấp số BH tại đây — sau phần kiểm tra nặng nhất, nên
            // bộ đếm số chỉ bị khóa trong vài lệnh ghi cuối giao dịch. Đơn kéo về nháp rồi
            // gửi lại đã có số BH thì giữ nguyên.
            if (order.draftNo && order.orderNo === order.draftNo) {
                order.orderNo = await this.orders.generateOrderNo(order.customerPartyId, order.orderDate, tx)
            }
            const policySnapshot = this.buildPolicySnapshot(order, checkResult, cycle)
            const violatedTypes = [...new Set(checkResult.violations.map((row) => row.approvalType))]
            const now = new Date()

            // Mọi đơn Sale nhập lên đều phải qua quản lý ký — không còn tự duyệt. Đơn
            // không vi phạm gì vẫn sinh một yêu cầu STANDARD để có người chịu trách nhiệm.
            const requiredTypes = violatedTypes.length
                ? violatedTypes
                : [SalesApprovalType.STANDARD]

            for (const type of requiredTypes) {
                await tx.salesApprovalRequest.create({
                    data: {
                        salesOrderId: id,
                        approvalCycle: cycle,
                        type,
                        status: SalesApprovalStatus.PENDING,
                        requestedById: actor.userId,
                        reasonDetail: {
                            violations: checkResult.violations
                                .filter((row) => row.approvalType === type)
                                .map((row) => ({ code: row.code, message: row.message, detail: row.detail })),
                        } as unknown as Prisma.InputJsonObject,
                    },
                })
            }

            const nextStatus = SalesOrderStatus.PENDING_REVIEW
            await tx.salesOrder.update({
                where: { id },
                data: {
                    orderNo: order.orderNo,
                    status: nextStatus,
                    approvalCycle: cycle,
                    submittedAt: now,
                    submittedById: actor.userId,
                    policySnapshot,
                    rejectedReason: null,
                    version: { increment: 1 },
                },
            })

            // Vận tải là work queue độc lập: tạo và thông báo ngay khi Sale gửi đơn,
            // tuyệt đối không đợi quản lý xe nhập chi phí hay đổi trạng thái chuyến.
            if (order.hasTransportFee) {
                const current = await tx.salesOrderTransportRequest.findUnique({
                    where: { salesOrderId: id },
                    select: { status: true },
                })
                const request = await tx.salesOrderTransportRequest.upsert({
                    where: { salesOrderId: id },
                    create: {
                        salesOrderId: id,
                        tripNo: `CX-${order.orderNo}`,
                        plannedVehiclePlate: order.transportVehiclePlate,
                        plannedDriverName: order.transportDriverName,
                    },
                    update: {
                        plannedVehiclePlate: order.transportVehiclePlate,
                        plannedDriverName: order.transportDriverName,
                        // Đơn thu hồi rồi gửi lại: yêu cầu xe đã đóng lúc thu hồi phải mở lại.
                        ...(current?.status === 'CANCELLED' ? { status: 'NEW', acknowledgedAt: null } : {}),
                    },
                    select: { id: true },
                })
                await this.notificationOutbox.emit(
                    {
                        eventType: SALES_NOTIFICATION_EVENTS.TRANSPORT_REQUESTED,
                        aggregateType: 'SALES_TRANSPORT_REQUEST',
                        aggregateId: request.id,
                        // Theo vòng gửi: gửi lại sau thu hồi phải báo lại cho đội xe.
                        dedupeKey: `${SALES_NOTIFICATION_EVENTS.TRANSPORT_REQUESTED}:${id}:cycle${cycle}`,
                        payload: {
                            entityType: 'SALES_TRANSPORT_REQUEST',
                            entityId: request.id,
                            workItemSourceType: 'SALES_TRANSPORT_REQUEST',
                            workItemSourceId: request.id,
                            actionRequired: true,
                            orderNo: order.orderNo,
                            customerName: order.customer.name,
                            vehiclePlate: order.transportVehiclePlate,
                            driverName: order.transportDriverName,
                            recipientPermissionCodes: [PERMISSIONS.operations.roadManage],
                        },
                    },
                    tx,
                )
            } else {
                // Sửa đơn bỏ CPVC rồi gửi lại: yêu cầu xe của lần trước không còn việc gì.
                await tx.salesOrderTransportRequest.updateMany({
                    where: { salesOrderId: id, status: { in: ['NEW', 'ACKNOWLEDGED'] } },
                    data: { status: 'CANCELLED' },
                })
            }

            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: id,
                eventType: 'SUBMIT',
                fromStatus: order.status,
                toStatus: nextStatus,
                actorId: actor.userId,
                cycle,
                metadata: {
                    violations: checkResult.violations.map((row) => row.code),
                    warnings: checkResult.warnings.map((row) => row.code),
                },
            })

            for (const type of requiredTypes) {
                const reasonSummary = checkResult.violations
                    .filter((row) => row.approvalType === type)
                    .map((row) => row.message)
                    .join(' ')
                await this.notificationOutbox.emit(
                    {
                        eventType: SALES_NOTIFICATION_EVENTS.ORDER_REVIEW_REQUESTED,
                        aggregateType: 'SALES_ORDER',
                        aggregateId: id,
                        dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_REVIEW_REQUESTED}:${id}:cycle${cycle}:${type}`,
                        payload: {
                            entityType: 'SALES_ORDER',
                            entityId: id,
                            workItemSourceType: 'SALES_ORDER_APPROVAL',
                            workItemSourceId: `${id}:${type}`,
                            actionRequired: true,
                            orderNo: order.orderNo,
                            customerName: order.customer.name,
                            approvalType: type,
                            approvalTypeLabel: APPROVAL_TYPE_LABELS[type],
                            reasonSummary,
                            cycle,
                            // Gửi lại sau khi bị từ chối: việc "sửa đơn" của Sale đã xong.
                            resolveWorkItems: [salesOrderFixTaskTarget(id)],
                            recipientPermissionCodes: [APPROVAL_TYPE_PERMISSIONS[type]],
                            excludeUserIds: actor.userId ? [actor.userId] : [],
                        },
                    },
                    tx,
                )
            }
            return { checkResult }
        })

        const detail = await this.orders.detail(id)
        // autoApproved giữ lại cho client cũ, nhưng nay luôn false: không còn tự duyệt.
        return { ...detail, submitResult: result.checkResult, autoApproved: false }
    }

    /** Shared by auto-approve at submit and by the last manual approval (SalesApprovalsService). */
    async emitOrderApproved(
        tx: Prisma.TransactionClient,
        args: {
            orderId: string
            orderNo: string
            customerName: string
            recipientUserIds: string[]
            cycle: number
        },
    ) {
        await this.notificationOutbox.emit(
            {
                eventType: SALES_NOTIFICATION_EVENTS.ORDER_APPROVED,
                aggregateType: 'SALES_ORDER',
                aggregateId: args.orderId,
                dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_APPROVED}:${args.orderId}:cycle${args.cycle}`,
                payload: {
                    entityType: 'SALES_ORDER',
                    entityId: args.orderId,
                    orderNo: args.orderNo,
                    customerName: args.customerName,
                    cycle: args.cycle,
                    recipientUserIds: args.recipientUserIds,
                },
            },
            tx,
        )
    }

    /**
     * Đơn lô có lịch thanh toán riêng: báo kế toán công nợ ngay khi duyệt. Khoản phải thu chỉ
     * sinh khi phát hành hóa đơn, nên không báo ở đây thì kế toán chưa biết các ngày phải thu.
     * Chỉ để biết, không giao việc. Số tiền gồm VAT, cùng cách chia với lúc phát hành hóa đơn
     * và màn Kế hoạch thanh toán.
     */
    private async emitLotPaymentPlan(tx: Prisma.TransactionClient, orderId: string, actor: SalesActor) {
        const order = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            select: {
                orderNo: true,
                approvalCycle: true,
                customer: { select: { name: true } },
                lines: { select: PAYMENT_PLAN_LINE_SELECT },
                paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
            },
        })
        if (!order.paymentPlans.length) return

        const total = paymentPlanOrderTotal(order.lines, await loadDefaultVat(tx))
        const amounts = paymentPlanAmounts(order.paymentPlans, total)
        const money = (value: Prisma.Decimal) => `${Math.round(value.toNumber()).toLocaleString('vi-VN')} đ`
        const planSummary = order.paymentPlans
            .map((plan, index) => {
                const day = plan.dueDate.toISOString().slice(0, 10).split('-').reverse().join('/')
                const percent = plan.percent ? `${plan.percent.toString()}% ` : ''
                return `Đợt ${index + 1}: ${day} ${percent}(${money(amounts[index])})`
            })
            .join('; ')
        await this.notificationOutbox.emit(
            {
                eventType: SALES_NOTIFICATION_EVENTS.LOT_PAYMENT_PLAN,
                aggregateType: 'SALES_ORDER',
                aggregateId: orderId,
                dedupeKey: `${SALES_NOTIFICATION_EVENTS.LOT_PAYMENT_PLAN}:${orderId}:cycle${order.approvalCycle}`,
                payload: {
                    entityType: 'SALES_ORDER',
                    entityId: orderId,
                    orderNo: order.orderNo,
                    customerName: order.customer.name,
                    totalAmount: money(total),
                    planSummary,
                    // Quyền hạn mức tín dụng là của kế toán công nợ (và kế toán trưởng); quyền đối
                    // trừ tiền về thì kế toán ngân hàng cũng có nên không dùng ở đây.
                    recipientPermissionCodes: [PERMISSIONS.sales.creditManage],
                    excludeUserIds: actor.userId ? [actor.userId] : [],
                },
            },
            tx,
        )
    }

    /**
     * Có hàng tự do mới (nhập kho, hóa đơn NCC mở hàng chờ): bù ngay cho các đơn đang chờ bù
     * vì hàng giữ của chúng đã được phân bổ lại cho đơn khác. Phải gọi trong cùng giao dịch
     * với sự kiện làm hàng tự do, để không đơn mới nào kịp giữ lô đó trước.
     */
    async backfillHoldReallocations(
        tx: Prisma.TransactionClient,
        args: { productIds: string[]; actor: SalesActor },
    ) {
        return this.holdReallocations.backfillOpen(tx, args)
    }

    /**
     * What an approved order does next depends on its kind: a LOT order only opens its draw
     * balances, a SINGLE order goes straight to holding stock and dispatching the warehouses.
     */
    async onApproved(tx: Prisma.TransactionClient, orderId: string, actor: SalesActor) {
        const order = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            select: {
                kind: true,
                orderNo: true,
                version: true,
                customer: { select: { name: true } },
            },
        })
        if (order.kind === SalesOrderKind.DAY_TRADE) {
            // Đối ứng mua-bán trong ngày không lấy tồn sẵn có lúc duyệt. Bộ phận mua
            // phải chốt một hoặc nhiều PO; hàng chỉ được giữ khi phiếu nhập được xác nhận.
            await tx.salesOrder.update({
                where: { id: orderId },
                data: { status: SalesOrderStatus.AWAITING_STOCK, version: { increment: 1 } },
            })
            await this.notificationOutbox.emit(
                {
                    eventType: PURCHASE_NOTIFICATION_EVENTS.SALES_ORDER_REQUESTED,
                    aggregateType: 'SALES_ORDER',
                    aggregateId: orderId,
                    dedupeKey: `${PURCHASE_NOTIFICATION_EVENTS.SALES_ORDER_REQUESTED}:${orderId}:v${order.version + 1}`,
                    payload: {
                        entityType: 'SALES_ORDER',
                        entityId: orderId,
                        workItemSourceType: 'SALES_ORDER',
                        workItemSourceId: orderId,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        actionRequired: true,
                        recipientPermissionCodes: [PERMISSIONS.purchases.create],
                    },
                },
                tx,
            )
            return { reservationId: null, fullyReserved: false, lines: [] }
        }
        // Người duyệt đã chọn lấy hàng đang giữ của đơn khác (chưa xuất kho, chưa hóa đơn):
        // chuyển lượng giữ đó sang đơn này trước khi kiểm tra tồn.
        const reallocated = await this.holdReallocations.executePlans(tx, orderId, actor)
        // Đơn đang chờ bù được ưu tiên tồn tự do trước đơn mới. Bỏ qua các đơn vừa bị lấy
        // hàng ở trên, không thì phần tồn tự do đơn này cần sẽ quay lại bù cho chính chúng.
        const orderProducts = await tx.salesOrderLine.findMany({
            where: { salesOrderId: orderId },
            select: { productId: true },
        })
        await this.holdReallocations.backfillOpen(tx, {
            productIds: [...new Set(orderProducts.map((line) => line.productId))],
            excludeDonorOrderIds: [orderId, ...reallocated.donorOrderIds],
            actor,
        })
        // Duyệt là cam kết thực hiện đơn, nên thiếu tồn phải chặn ngay tại đây. Việc kiểm
        // tra lại khi giữ hàng phía dưới vẫn cần thiết để chống trường hợp hai đơn duyệt sát nhau.
        const stockWarnings = (await this.checks.run(tx, orderId)).warnings.filter(
            (warning) => warning.code === 'INSUFFICIENT_AVAILABLE_STOCK',
        )
        if (stockWarnings.length) {
            throw new BadRequestException({
                code: 'INSUFFICIENT_AVAILABLE_STOCK',
                message: `Không thể duyệt vì tồn kho chưa đủ: ${stockWarnings.map((warning) => warning.message).join('; ')}`,
                details: stockWarnings,
            })
        }
        // Hạn mức bán lúc khan hàng: đơn lẻ/đơn lô tính vào hạn mức ngay lúc duyệt (đơn lô tính cả lô).
        await this.quotas.assertWithinQuota(tx, orderId)
        if (order.kind === SalesOrderKind.LOT) {
            // Đơn lô là cam kết cả lô cho khách: giữ đủ ngay khi duyệt. Khi khách rút,
            // lượng giữ này được chuyển sang yêu cầu rút chứ không giữ trùng lần hai.
            const outcome = await this.reservations.reserveOrder(tx, orderId, actor)
            if (!outcome.fullyReserved) {
                throw new BadRequestException({
                    code: 'INSUFFICIENT_AVAILABLE_STOCK',
                    message: `Không thể duyệt vì tồn kho chưa đủ: ${outcome.lines
                        .filter((line) => !new Prisma.Decimal(line.shortageQty).isZero())
                        .map((line) => `${line.productName} tại ${line.warehouseName} thiếu ${line.shortageQty}`)
                        .join('; ')}`,
                    details: outcome.lines,
                })
            }
            await this.lots.openPositions(tx, orderId)
            await this.emitLotPaymentPlan(tx, orderId, actor)
            return outcome
        }
        const outcome = await this.reserveAndDispatch(tx, orderId, actor)
        if (!outcome.fullyReserved) {
            throw new BadRequestException({
                code: 'INSUFFICIENT_AVAILABLE_STOCK',
                message: `Không thể duyệt vì tồn kho chưa đủ: ${outcome.lines
                    .filter((line) => !new Prisma.Decimal(line.shortageQty).isZero())
                    .map((line) => `${line.productName} tại ${line.warehouseName} thiếu ${line.shortageQty}`)
                    .join('; ')}`,
                details: outcome.lines,
            })
        }
        return outcome
    }

    /**
     * Approval does not touch stock — it triggers the hold, and a fully held order is
     * dispatched to the warehouses straight away (spec v1.2 §4.1, §8.1). Never throws on
     * shortage: the order parks at PARTIALLY_RESERVED/AWAITING_STOCK and sales can retry.
     */
    async reserveAndDispatch(tx: Prisma.TransactionClient, orderId: string, actor: SalesActor) {
        const outcome = await this.reservations.reserveOrder(tx, orderId, actor)
        if (outcome.fullyReserved) {
            await this.deliveries.createForOrder(tx, orderId, actor)
        } else if (outcome.lines.length) {
            const order = await tx.salesOrder.findUniqueOrThrow({
                where: { id: orderId },
                select: {
                    orderNo: true,
                    createdById: true,
                    submittedById: true,
                    version: true,
                    customer: { select: { name: true } },
                },
            })
            const shortages = outcome.lines.filter((line) => !new Prisma.Decimal(line.shortageQty).isZero())
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ORDER_STOCK_INSUFFICIENT,
                    aggregateType: 'SALES_ORDER',
                    aggregateId: orderId,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_STOCK_INSUFFICIENT}:${orderId}:v${order.version}`,
                    payload: {
                        entityType: 'SALES_ORDER',
                        entityId: orderId,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        shortageSummary: shortages
                            .map(
                                (line) =>
                                    `${line.productName} tại ${line.warehouseName}: thiếu ${line.shortageQty}`,
                            )
                            .join('; '),
                        recipientUserIds: [order.createdById, order.submittedById].filter(
                            (value): value is string => !!value,
                        ),
                        recipientPermissionCodes: [PERMISSIONS.sales.deliveryConfirm],
                    },
                },
                tx,
            )
        }
        await this.orderStatus.recompute(tx, orderId)
        return outcome
    }

    /**
     * Lý do đơn đã duyệt không thể trả về chờ duyệt, hoặc null nếu được phép.
     * Dùng chung cho thao tác trả về và hàng đợi duyệt (để ẩn/mờ nút trước khi bấm).
     */
    async findReturnToReviewBlock(
        tx: Prisma.TransactionClient,
        orderId: string,
    ): Promise<{ code: string; message: string } | null> {
        const order = await tx.salesOrder.findUnique({
            where: { id: orderId },
            select: {
                orderNo: true,
                kind: true,
                status: true,
                purchaseOrders: {
                    where: { status: { not: 'CANCELLED' } },
                    select: { orderNo: true },
                },
            },
        })
        if (!order) return { code: 'SALES_ORDER_NOT_FOUND', message: 'Không tìm thấy đơn bán.' }
        if (!WORKFLOW_KINDS.includes(order.kind)) {
            return {
                code: 'SALES_ORDER_KIND_NOT_INTERNAL',
                message: 'Loại đơn bán không hỗ trợ quy trình kiểm duyệt này.',
            }
        }
        const reopenable: SalesOrderStatus[] = [
            SalesOrderStatus.CONFIRMED,
            SalesOrderStatus.AWAITING_STOCK,
            SalesOrderStatus.PARTIALLY_RESERVED,
            SalesOrderStatus.RESERVED,
            SalesOrderStatus.WAREHOUSE_PROCESSING,
        ]
        if (!reopenable.includes(order.status)) {
            return {
                code: 'SALES_ORDER_NOT_REOPENABLE',
                message: `Đơn ${order.orderNo} không thể trả về chờ duyệt ở trạng thái ${order.status}.`,
            }
        }
        // Hóa đơn đã ra (hoặc đang/đã từng gửi MISA) là chứng từ pháp lý kèm công nợ: đơn
        // quay về chờ duyệt thì hóa đơn và công nợ đó treo trên một đơn chưa được duyệt.
        // Đơn lô xuất HĐ ngay khi xác nhận, và đơn có HĐ lập trước xuất kho, rơi đúng vào đây.
        const effectiveInvoice = await tx.salesInvoice.findFirst({
            where: {
                status: { notIn: [SalesInvoiceStatus.DRAFT, SalesInvoiceStatus.CANCELLED] },
                OR: [{ salesOrderId: orderId }, { withdrawalRequest: { salesOrderId: orderId } }],
            },
            select: { invoiceNoInternal: true, misaInvoiceNo: true, status: true },
        })
        if (effectiveInvoice) {
            return {
                code: 'SALES_ORDER_HAS_EFFECTIVE_INVOICE',
                message: `Đơn đã có hóa đơn ${effectiveInvoice.misaInvoiceNo ?? effectiveInvoice.invoiceNoInternal} (${effectiveInvoice.status}) — hủy hoặc điều chỉnh hóa đơn trước khi trả về chờ duyệt.`,
            }
        }
        const pendingAdjustment = await tx.salesOrderAdjustment.findFirst({
            where: { salesOrderId: orderId, status: SalesApprovalStatus.PENDING },
            select: { adjustmentNo: true },
        })
        if (pendingAdjustment) {
            return {
                code: 'SALES_ORDER_HAS_PENDING_ADJUSTMENT',
                message: `Đơn đang có phiếu điều chỉnh ${pendingAdjustment.adjustmentNo} chờ duyệt — duyệt hoặc từ chối phiếu đó trước.`,
            }
        }
        if (await this.deliveries.hasPostedDelivery(tx, orderId)) {
            return {
                code: 'SALES_ORDER_HAS_POSTED_DELIVERY',
                message: 'Đơn đã có phiếu xuất kho thành công — phải xử lý bằng chứng từ điều chỉnh.',
            }
        }
        if (order.kind === SalesOrderKind.DAY_TRADE && order.purchaseOrders.length) {
            return {
                code: 'DAY_TRADE_HAS_ACTIVE_PURCHASE_ORDER',
                message: `Đơn đối ứng đang gắn với đơn mua ${order.purchaseOrders.map((row) => row.orderNo).join(', ')} nên không thể trả về chờ duyệt.`,
            }
        }
        if (order.kind === SalesOrderKind.LOT) {
            const withdrawalCount = await tx.salesLotWithdrawalRequest.count({ where: { salesOrderId: orderId } })
            const changedPositionCount = await tx.salesLotPosition.count({
                where: {
                    orderLine: { salesOrderId: orderId },
                    OR: [{ issuedQty: { gt: 0 } }, { adjustedQty: { gt: 0 } }, { adjustments: { some: {} } }],
                },
            })
            if (withdrawalCount || changedPositionCount) {
                return {
                    code: 'SALES_LOT_HAS_WITHDRAWAL_HISTORY',
                    message: 'Đơn lô đã phát sinh rút hàng hoặc điều chỉnh — không thể trả về chờ duyệt.',
                }
            }
        }
        return null
    }

    /**
     * Reopens an already-approved order for approval again. This is deliberately blocked
     * once any warehouse issue was posted: at that point a correction document is required.
     */
    async returnApprovedOrderToReview(tx: Prisma.TransactionClient, orderId: string, actor: SalesActor) {
        // Khóa đầu đơn: không cho chạy song song với tạo/duyệt đơn điều chỉnh.
        await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${orderId}::uuid FOR UPDATE`
        const order = await tx.salesOrder.findUnique({
            where: { id: orderId },
            select: { id: true, orderNo: true, kind: true, status: true, approvalCycle: true, version: true },
        })
        if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
        const block = await this.findReturnToReviewBlock(tx, orderId)
        if (block) throw new BadRequestException(block)
        if (order.kind === SalesOrderKind.LOT) {
            await tx.salesLotPosition.deleteMany({ where: { orderLine: { salesOrderId: orderId } } })
        }

        const reason = `Trả đơn ${order.orderNo} về chờ duyệt`
        // Hóa đơn nháp chỉ là ảnh chụp theo đơn cũ; để lại thì lần "Lập hóa đơn" sau vẫn
        // trả về đúng bản nháp đó với giá/lượng trước khi duyệt lại.
        await tx.salesInvoice.updateMany({
            where: {
                status: SalesInvoiceStatus.DRAFT,
                OR: [{ salesOrderId: orderId }, { withdrawalRequest: { salesOrderId: orderId } }],
            },
            data: {
                status: SalesInvoiceStatus.CANCELLED,
                cancelledAt: new Date(),
                cancelledById: actor.userId,
                cancelReason: reason,
                version: { increment: 1 },
            },
        })
        await this.deliveries.voidOpenDeliveries(tx, orderId, actor, reason)
        await this.reservations.releaseOrder(tx, orderId, actor, reason)
        // Hàng đơn này đã lấy của đơn khác quay về đúng đơn đó.
        await this.holdReallocations.afterRecipientReleased(tx, orderId, actor)
        await tx.salesApprovalRequest.updateMany({
            where: {
                salesOrderId: orderId,
                approvalCycle: order.approvalCycle,
                status: SalesApprovalStatus.APPROVED,
            },
            data: { status: SalesApprovalStatus.PENDING, decidedById: null, decidedAt: null, decisionNote: null },
        })
        await tx.salesOrder.update({
            where: { id: orderId },
            data: {
                status: SalesOrderStatus.PENDING_REVIEW,
                approvedAt: null,
                approvedById: null,
                version: { increment: 1 },
            },
        })
        await this.events.record(tx, {
            entityType: 'SALES_ORDER',
            entityId: orderId,
            eventType: 'RETURN_TO_REVIEW',
            fromStatus: order.status,
            toStatus: SalesOrderStatus.PENDING_REVIEW,
            actorId: actor.userId,
            reason,
            cycle: order.approvalCycle,
            version: order.version + 1,
        })
    }

    /** Manual retry for an order parked at AWAITING_STOCK/PARTIALLY_RESERVED. */
    async retryReserve(id: string, actor: SalesActor) {
        await this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id },
                select: { id: true, kind: true, status: true },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            this.assertInternalKind(order.kind)
            const retryable: SalesOrderStatus[] = [
                SalesOrderStatus.CONFIRMED,
                SalesOrderStatus.AWAITING_STOCK,
                SalesOrderStatus.PARTIALLY_RESERVED,
            ]
            if (!retryable.includes(order.status)) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_RESERVABLE',
                    message: `Không thể giữ hàng cho đơn ở trạng thái ${order.status}.`,
                })
            }
            await this.reserveAndDispatch(tx, id, actor)
        })
        return this.orders.detail(id)
    }

    async recall(id: string, actor: SalesActor) {
        await this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id },
                include: {
                    customer: { select: { name: true } },
                    approvalRequests: { where: { status: { not: SalesApprovalStatus.STALE } } },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            this.assertInternalKind(order.kind)
            if (order.status !== SalesOrderStatus.PENDING_REVIEW) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_RECALLABLE',
                    message: 'Chỉ thu hồi được đơn đang chờ kiểm duyệt.',
                })
            }
            const currentCycle = order.approvalRequests.filter(
                (request) => request.approvalCycle === order.approvalCycle,
            )
            if (currentCycle.some((request) => request.status !== SalesApprovalStatus.PENDING)) {
                // Spec §5 (workflow gốc): chỉ thu hồi khi CHƯA có người xử lý.
                throw new BadRequestException({
                    code: 'SALES_ORDER_ALREADY_PROCESSED',
                    message: 'Đã có bộ phận xử lý yêu cầu duyệt — không thể thu hồi, hãy chờ kết quả.',
                })
            }
            await tx.salesApprovalRequest.updateMany({
                where: {
                    salesOrderId: id,
                    approvalCycle: order.approvalCycle,
                    status: SalesApprovalStatus.PENDING,
                },
                data: { status: SalesApprovalStatus.CANCELLED },
            })
            await tx.salesOrder.update({
                where: { id },
                data: { status: SalesOrderStatus.DRAFT, version: { increment: 1 } },
            })
            // Đơn về nháp thì đội xe không còn việc để chạy; gửi lại sẽ mở lại yêu cầu.
            const transportRequest = await tx.salesOrderTransportRequest.findUnique({
                where: { salesOrderId: id },
                select: { id: true, status: true },
            })
            if (transportRequest && (transportRequest.status === 'NEW' || transportRequest.status === 'ACKNOWLEDGED')) {
                await tx.salesOrderTransportRequest.update({
                    where: { id: transportRequest.id },
                    data: { status: 'CANCELLED' },
                })
                if (transportRequest.status === 'ACKNOWLEDGED') {
                    // Đội xe đã nhận việc (có thể đã xếp xe) thì phải được báo hủy.
                    await this.notificationOutbox.emit(
                        {
                            eventType: SALES_NOTIFICATION_EVENTS.TRANSPORT_CANCELLED,
                            aggregateType: 'SALES_TRANSPORT_REQUEST',
                            aggregateId: transportRequest.id,
                            dedupeKey: `${SALES_NOTIFICATION_EVENTS.TRANSPORT_CANCELLED}:${id}:recall-cycle${order.approvalCycle}`,
                            payload: {
                                entityType: 'SALES_TRANSPORT_REQUEST',
                                entityId: transportRequest.id,
                                workItemSourceType: 'SALES_TRANSPORT_REQUEST',
                                workItemSourceId: transportRequest.id,
                                orderNo: order.orderNo,
                                resolvedActions: ['VIEW_SALES_TRANSPORT_REQUEST'],
                                recipientPermissionCodes: [PERMISSIONS.operations.roadManage],
                                excludeUserIds: actor.userId ? [actor.userId] : [],
                            },
                        },
                        tx,
                    )
                } else {
                    // Chưa ai nhận: chỉ cần rút việc khỏi hàng chờ, gửi lại đơn sẽ mở lại yêu cầu.
                    await this.notificationOutbox.resolveWorkItems(
                        [transportTaskTarget(transportRequest.id)],
                        tx,
                    )
                }
            }
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: id,
                eventType: 'RECALL',
                fromStatus: order.status,
                toStatus: SalesOrderStatus.DRAFT,
                actorId: actor.userId,
                cycle: order.approvalCycle,
            })
            // Người duyệt không cần một thông báo "đã thu hồi": việc chờ duyệt tự rút khỏi hàng chờ.
            await this.notificationOutbox.resolveWorkItems(
                salesApprovalTaskTargets(
                    id,
                    currentCycle.map((request) => request.type),
                    order.approvalCycle,
                ),
                tx,
            )
        })
        return this.orders.detail(id)
    }

    async cancel(id: string, reason: string | undefined, actor: SalesActor) {
        if (!reason?.trim()) {
            throw new BadRequestException({
                code: 'CANCEL_REASON_REQUIRED',
                message: 'Hủy đơn bắt buộc phải nhập lý do.',
            })
        }
        const cancellableStatuses: SalesOrderStatus[] = [
            SalesOrderStatus.DRAFT,
            SalesOrderStatus.PENDING_REVIEW,
            SalesOrderStatus.REJECTED,
            SalesOrderStatus.CONFIRMED,
            SalesOrderStatus.AWAITING_STOCK,
            SalesOrderStatus.PARTIALLY_RESERVED,
            SalesOrderStatus.RESERVED,
            // Allowed only while no delivery has posted — checked below (spec v1.2 §4.1).
            SalesOrderStatus.WAREHOUSE_PROCESSING,
        ]
        await this.prisma.$transaction(async (tx) => {
            // Đồng bộ với transaction tạo đơn mua đối ứng. Nếu hai thao tác diễn ra
            // cùng lúc thì một bên phải nhìn thấy kết quả của bên kia trước khi quyết định.
            await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${id}::uuid FOR UPDATE`
            const order = await tx.salesOrder.findUnique({
                where: { id },
                include: {
                    customer: { select: { name: true } },
                    approvalRequests: { where: { status: SalesApprovalStatus.PENDING } },
                    purchaseOrders: {
                        where: { status: { not: 'CANCELLED' } },
                        select: { id: true, orderNo: true },
                    },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            this.assertInternalKind(order.kind)
            if (!cancellableStatuses.includes(order.status)) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_CANCELLABLE',
                    message: `Không thể hủy đơn ở trạng thái ${order.status}.`,
                })
            }
            if (await this.deliveries.hasPostedDelivery(tx, id)) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_HAS_POSTED_DELIVERY',
                    message: 'Đơn đã có lệnh xuất kho thành công — phải xử lý bằng chứng từ điều chỉnh.',
                })
            }
            if (order.kind === SalesOrderKind.DAY_TRADE && order.purchaseOrders.length) {
                throw new BadRequestException({
                    code: 'DAY_TRADE_HAS_ACTIVE_PURCHASE_ORDER',
                    message: `Đơn đối ứng đang gắn với đơn mua ${order.purchaseOrders.map((row) => row.orderNo).join(', ')}. Hãy hủy hoặc bỏ liên kết đơn mua trước.`,
                    detail: { purchaseOrders: order.purchaseOrders },
                })
            }
            const liveInvoices = await tx.salesInvoice.findMany({
                where: {
                    status: { not: 'CANCELLED' },
                    OR: [
                        { salesOrderId: id },
                        { withdrawalRequest: { salesOrderId: id } },
                    ],
                },
                select: { id: true, invoiceNoInternal: true, status: true },
            })
            const nonDraftInvoice = liveInvoices.find((invoice) => invoice.status !== 'DRAFT')
            if (nonDraftInvoice) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_HAS_EFFECTIVE_INVOICE',
                    message: `Đơn đã có hóa đơn ${nonDraftInvoice.invoiceNoInternal} ở trạng thái ${nonDraftInvoice.status}. Phải xử lý hóa đơn trước khi hủy đơn.`,
                    detail: nonDraftInvoice,
                })
            }
            const cancelReason = reason.trim()
            if (liveInvoices.length) {
                await tx.salesInvoice.updateMany({
                    where: { id: { in: liveInvoices.map((invoice) => invoice.id) }, status: 'DRAFT' },
                    data: {
                        status: 'CANCELLED',
                        cancelledAt: new Date(),
                        cancelledById: actor.userId,
                        cancelReason,
                        version: { increment: 1 },
                    },
                })
            }
            await this.deliveries.voidOpenDeliveries(tx, id, actor, cancelReason)
            await this.reservations.releaseOrder(tx, id, actor, cancelReason)
            // Hàng đơn này đã lấy của đơn khác quay về đúng đơn đó.
            await this.holdReallocations.afterRecipientReleased(tx, id, actor)
            await tx.salesApprovalRequest.updateMany({
                where: { salesOrderId: id, status: SalesApprovalStatus.PENDING },
                data: { status: SalesApprovalStatus.CANCELLED },
            })
            // Hàng giữ và lệnh xuất của các lần rút đã nhả/hủy ở trên (chúng mang salesOrderId
            // của đơn lô) — đóng luôn các phiếu rút đó, không để phiếu "Đã giữ hàng" trỏ vào
            // một đơn đã hủy.
            if (order.kind === SalesOrderKind.LOT) {
                await this.withdrawals.cancelForLotOrder(tx, id, actor, cancelReason)
            }
            // Điều chỉnh đang chờ duyệt của một đơn đã hủy không còn gì để áp dụng.
            await tx.salesOrderAdjustment.updateMany({
                where: { salesOrderId: id, status: SalesApprovalStatus.PENDING },
                data: {
                    status: SalesApprovalStatus.CANCELLED,
                    decidedById: actor.userId,
                    decidedAt: new Date(),
                    decisionNote: `Đơn đã hủy: ${cancelReason}`,
                },
            })
            await tx.salesLotAdjustment.updateMany({
                where: { position: { orderLine: { salesOrderId: id } }, status: SalesApprovalStatus.PENDING },
                data: {
                    status: SalesApprovalStatus.CANCELLED,
                    decidedById: actor.userId,
                    decidedAt: new Date(),
                    decisionNote: `Đơn đã hủy: ${cancelReason}`,
                },
            })
            await tx.salesOrder.update({
                where: { id },
                data: {
                    status: SalesOrderStatus.CANCELLED,
                    cancelledAt: new Date(),
                    cancelledById: actor.userId,
                    version: { increment: 1 },
                },
            })
            const transportRequest = await tx.salesOrderTransportRequest.findUnique({
                where: { salesOrderId: id },
                select: { id: true },
            })
            if (transportRequest) {
                await tx.salesOrderTransportRequest.update({
                    where: { id: transportRequest.id },
                    data: { status: 'CANCELLED' },
                })
                await this.notificationOutbox.emit(
                    {
                        eventType: SALES_NOTIFICATION_EVENTS.TRANSPORT_CANCELLED,
                        aggregateType: 'SALES_TRANSPORT_REQUEST',
                        aggregateId: transportRequest.id,
                        dedupeKey: `${SALES_NOTIFICATION_EVENTS.TRANSPORT_CANCELLED}:${id}`,
                        payload: {
                            entityType: 'SALES_TRANSPORT_REQUEST',
                            entityId: transportRequest.id,
                            workItemSourceType: 'SALES_TRANSPORT_REQUEST',
                            workItemSourceId: transportRequest.id,
                            orderNo: order.orderNo,
                            resolvedActions: ['VIEW_SALES_TRANSPORT_REQUEST'],
                            recipientPermissionCodes: [PERMISSIONS.operations.roadManage],
                            excludeUserIds: actor.userId ? [actor.userId] : [],
                        },
                    },
                    tx,
                )
            }
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: id,
                eventType: 'CANCEL',
                fromStatus: order.status,
                toStatus: SalesOrderStatus.CANCELLED,
                actorId: actor.userId,
                reason: reason ?? null,
                cycle: order.approvalCycle,
            })

            // Chỉ người duyệt đang có việc chờ (đơn còn ở bước duyệt) mới cần biết đơn đã hủy;
            // người đã duyệt ở các vòng trước thì không.
            const pendingApprovers =
                order.status === SalesOrderStatus.PENDING_REVIEW
                    ? [
                          ...new Set(
                              order.approvalRequests
                                  .filter((request) => request.approvalCycle === order.approvalCycle)
                                  .map((request) => APPROVAL_TYPE_PERMISSIONS[request.type]),
                          ),
                      ]
                    : []
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ORDER_CANCELLED,
                    aggregateType: 'SALES_ORDER',
                    aggregateId: id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_CANCELLED}:${id}:v${order.version + 1}`,
                    payload: {
                        entityType: 'SALES_ORDER',
                        entityId: id,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        reasonSummary: reason ?? '',
                        cycle: order.approvalCycle,
                        // Đơn hủy thì mọi việc còn treo của đơn đều hết hiệu lực.
                        resolveWorkItems: [
                            ...salesApprovalTaskTargets(id),
                            salesOrderFixTaskTarget(id),
                            purchaseForSalesOrderTaskTarget(id),
                        ],
                        recipientUserIds: order.createdById ? [order.createdById] : [],
                        recipientPermissionCodes: pendingApprovers,
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
        })
        return this.orders.detail(id)
    }

    /** Read-only preview of the internal checks for the Sale before submitting. */
    async previewChecks(id: string) {
        const order = await this.prisma.salesOrder.findUnique({
            where: { id },
            select: { id: true, kind: true },
        })
        if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
        this.assertInternalKind(order.kind)
        return this.checks.run(this.prisma, id)
    }
}
