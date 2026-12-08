import { Injectable, NotFoundException } from '@nestjs/common'
import {
    ContractStatus,
    CustomerReceiptStatus,
    CustomerStatus,
    Prisma,
    ReceivableAllocationStatus,
    SalesApprovalStatus,
    SalesDeliveryStatus,
    SalesInvoiceStatus,
    SalesOrderKind,
    SalesOrderStatus,
    SalesReturnStatus,
    SalesWithdrawalStatus,
} from '@prisma/client'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { MERCHANT_LABELS, PartyMerchantService } from 'src/modules/customers/party-merchant.service'
import {
    addDays,
    bucketWeekly,
    dateColumnKey,
    dayKeyVn,
    debtSeries,
    diffDays,
    forecastDebt,
    forecastVolume,
    LedgerItem,
    orderRhythm,
    PAST_WEEKS,
    payStats,
    percentChange,
    productShift,
    weekEnds,
} from './customer-360.calc'
import { ReceivableInterestService } from './receivable-interest.service'
import { ReceivablesService } from './receivables.service'
import { SalesManagementReportService } from './sales-management-report.service'
import { SalesOrderChecksService } from './sales-order-checks.service'
import { SalesPaymentPlansService } from './sales-payment-plans.service'

const WINDOW_DAYS = 460
const CONTRACT_WARN_DAYS = 45
const STALE_LOT_DAYS = 60

const CLOSED_STATUSES: SalesOrderStatus[] = [
    SalesOrderStatus.DRAFT,
    SalesOrderStatus.REJECTED,
    SalesOrderStatus.CANCELLED,
    SalesOrderStatus.COMPLETED,
]
const NOT_BUYING_STATUSES: SalesOrderStatus[] = [SalesOrderStatus.DRAFT, SalesOrderStatus.REJECTED, SalesOrderStatus.CANCELLED]
const ACTIVE_WITHDRAWALS: SalesWithdrawalStatus[] = [
    SalesWithdrawalStatus.APPROVED,
    SalesWithdrawalStatus.RESERVED,
    SalesWithdrawalStatus.WAREHOUSE_PROCESSING,
    SalesWithdrawalStatus.ISSUED,
]

type Level = 'HIGH' | 'MEDIUM' | 'LOW'
type Attention = { code: string; level: Level; title: string; detail: string; path: string | null }
type Insight = { code: string; tone: 'BAD' | 'GOOD' | 'NEUTRAL'; title: string; detail: string }
type TimelineEvent = { day: string; type: 'CONTRACT' | 'LIMIT' | 'LOT' | 'RETURN' | 'ADJUSTMENT' | 'DUE'; title: string; path: string | null; warning: boolean }
type Activity = { at: string; type: string; title: string; path: string | null }

const num = (value: Prisma.Decimal | number | string | null | undefined) => Number(value ?? 0)
const vnd = (value: number) =>
    Math.abs(value) >= 1e9
        ? `${(value / 1e9).toLocaleString('vi-VN', { maximumFractionDigits: 2 })} tỷ`
        : `${(value / 1e6).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} triệu`
const qtyText = (value: number) => Math.round(value).toLocaleString('vi-VN')
const dayText = (key: string) => key.split('-').reverse().join('/')
const total = <T>(rows: T[], pick: (row: T) => number) => rows.reduce((sum, row) => sum + pick(row), 0)

/**
 * Màn Khách hàng 360° cho giám đốc và quản lý sale: gộp mọi thứ đã có về một khách (họ là ai, mua
 * thế nào, nợ và trả thế nào, đang dở việc gì, sắp tới ra sao). Chỉ đọc. Các con số đã có nơi tính
 * chính thức (hạn mức đã dùng, lịch thanh toán, lãi/lỗ, lãi mất do nợ) thì gọi lại đúng nơi đó.
 */
@Injectable()
export class Customer360Service {
    constructor(
        private readonly prisma: PrismaService,
        private readonly merchants: PartyMerchantService,
        private readonly checks: SalesOrderChecksService,
        private readonly receivables: ReceivablesService,
        private readonly paymentPlans: SalesPaymentPlansService,
        private readonly managementReport: SalesManagementReportService,
        private readonly interest: ReceivableInterestService,
    ) {}

    private canSeeDebt(permissions: string[]) {
        return permissions.includes('system.rbac.admin') || permissions.includes(PERMISSIONS.sales.receivableView)
    }

    async detail(customerId: string, permissions: string[]) {
        const canSeeDebt = this.canSeeDebt(permissions)
        const today = dayKeyVn(new Date())
        const since = new Date(`${addDays(today, -WINDOW_DAYS)}T00:00:00+07:00`)

        const customer = await this.loadCustomer(customerId)
        const [merchantRole, deliveries, firstDelivery, returns, orders, withdrawals, adjustments, lots, debtData] = await Promise.all([
            this.merchants.merchantRoleAt(customerId),
            this.loadDeliveries(customerId, since),
            this.prisma.salesDelivery.findFirst({
                where: { status: SalesDeliveryStatus.POSTED, salesOrder: { customerPartyId: customerId }, deliveredAt: { not: null } },
                orderBy: { deliveredAt: 'asc' },
                select: { deliveredAt: true },
            }),
            this.prisma.salesReturn.findMany({
                where: { status: SalesReturnStatus.POSTED, salesOrder: { customerPartyId: customerId }, receivedAt: { gte: since } },
                select: {
                    returnNo: true,
                    receivedAt: true,
                    salesOrderId: true,
                    lines: { select: { actualQty: true, orderLine: { select: { product: { select: { code: true, uom: true } } } } } },
                },
            }),
            this.loadOrders(customerId, since),
            this.prisma.salesLotWithdrawalRequest.findMany({
                where: { customerPartyId: customerId, requestDate: { gte: since }, status: { in: ACTIVE_WITHDRAWALS } },
                select: { requestDate: true },
            }),
            this.prisma.salesOrderAdjustment.findMany({
                where: { salesOrder: { customerPartyId: customerId }, status: SalesApprovalStatus.APPROVED, decidedAt: { gte: since } },
                select: { adjustmentNo: true, decidedAt: true, reason: true, salesOrderId: true },
            }),
            this.loadLots(customerId, today),
            canSeeDebt ? this.loadDebt(customerId, today) : Promise.resolve(null),
        ])

        // ---------------------------------------------------------- mua hàng
        const allLines = deliveries.flatMap((delivery) =>
            delivery.lines.map((line) => ({
                day: dayKeyVn(delivery.deliveredAt!),
                qty: num(line.actualQty),
                product: line.orderLine.product,
                warehouse: delivery.warehouse,
                plate: delivery.vehiclePlate,
                deliveryId: delivery.id,
            })),
        )
        // Không cộng lẫn lít với kg: lấy đơn vị chiếm đa số, đơn vị khác chỉ báo là có.
        const byUom = new Map<string, number>()
        for (const line of allLines) byUom.set(line.product.uom, (byUom.get(line.product.uom) ?? 0) + 1)
        const uom = [...byUom.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'LITER'
        const lines = allLines.filter((line) => line.product.uom === uom)
        const returnLines = returns.flatMap((row) =>
            row.lines
                .filter((line) => line.orderLine.product.uom === uom && row.receivedAt)
                .map((line) => ({ day: dayKeyVn(row.receivedAt!), qty: -num(line.actualQty), productCode: line.orderLine.product.code })),
        )
        const volume = [...lines.map((line) => ({ day: line.day, qty: line.qty, productCode: line.product.code })), ...returnLines]
        const between = (from: string, to: string) =>
            total(volume.filter((row) => row.day > from && row.day <= to), (row) => row.qty)
        const weekly = bucketWeekly(volume.map((row) => ({ day: row.day, value: row.qty })), today)
        const firstDay = firstDelivery?.deliveredAt ? dayKeyVn(firstDelivery.deliveredAt) : null
        const history = firstDay ? diffDays(firstDay, today) : 0

        const qty90 = between(addDays(today, -90), today)
        const qtyPrevious90 = between(addDays(today, -180), addDays(today, -90))
        const qtyLastYear90 = between(addDays(today, -455), addDays(today, -365))
        // Chưa đủ lịch sử cho cả kỳ so sánh thì không ra phần trăm (không thì khách mới nào cũng "tăng vọt").
        const change90 = history >= 180 ? percentChange(qty90, qtyPrevious90) : null
        const changeYear = history >= 455 ? percentChange(qty90, qtyLastYear90) : null

        const buyingOrders = orders.filter((order) => !NOT_BUYING_STATUSES.includes(order.status))
        const rhythm = orderRhythm(
            [...buyingOrders.map((order) => dateColumnKey(order.orderDate)), ...withdrawals.map((row) => dateColumnKey(row.requestDate))],
            today,
        )
        const yearLines = lines.filter((line) => line.day > addDays(today, -365))
        const yearQty = total(yearLines, (line) => line.qty)
        const group = <T extends { id: string; code: string; name: string }>(pick: (line: (typeof lines)[number]) => T) => {
            const map = new Map<string, { id: string; code: string; name: string; qty: number }>()
            for (const line of yearLines) {
                const entity = pick(line)
                const row = map.get(entity.id) ?? { id: entity.id, code: entity.code, name: entity.name, qty: 0 }
                row.qty += line.qty
                map.set(entity.id, row)
            }
            return [...map.values()].sort((a, b) => b.qty - a.qty).map((row) => ({ ...row, share: yearQty ? (row.qty / yearQty) * 100 : 0 }))
        }
        const lastPrices = new Map<string, { day: string; unitPrice: number; discount: number }>()
        for (const order of [...buyingOrders].reverse())
            for (const line of order.lines)
                lastPrices.set(line.product.id, {
                    day: dateColumnKey(order.orderDate),
                    unitPrice: num(line.unitPrice),
                    discount: num(line.discountAmount),
                })
        const products = group((line) => line.product).map((row) => ({ ...row, last: lastPrices.get(row.id) ?? null }))
        const trips = new Map<string, Set<string>>()
        for (const line of yearLines)
            if (line.plate?.trim()) {
                const plate = line.plate.trim().toUpperCase()
                trips.set(plate, (trips.get(plate) ?? new Set()).add(line.deliveryId))
            }
        const discountOf = (from: string, to: string) => {
            const rows = buyingOrders
                .filter((order) => dateColumnKey(order.orderDate) > from && dateColumnKey(order.orderDate) <= to)
                .flatMap((order) => order.lines)
            const qty = total(rows, (line) => num(line.orderedActualQty))
            return qty ? total(rows, (line) => num(line.orderedActualQty) * num(line.discountAmount)) / qty : null
        }

        // ---------------------------------------------------------- hợp đồng
        const contracts = customer.contracts.map((row) => {
            const startDate = dayKeyVn(row.startDate)
            const endDate = dayKeyVn(row.endDate)
            const state =
                row.status !== ContractStatus.Active ? row.status : startDate > today ? 'Upcoming' : endDate < today ? 'Expired' : 'Active'
            return { id: row.id, code: row.code, name: row.name, typeName: row.contractType.name, allowsTrading: row.contractType.allowsTrading, startDate, endDate, state }
        })
        // Cùng điều kiện với lúc nhập đơn: hợp đồng Active, loại cho phép mua bán, còn hạn.
        const tradingUntil = this.tradingUntil(contracts, today)
        const tradingDaysLeft = tradingUntil ? diffDays(today, tradingUntil) : null

        // ---------------------------------------------------------- dự báo
        const volumeForecast = forecastVolume(weekly, firstDay, today)
        const qty12w = total(weekly.slice(-12), (value) => value)
        const billed12w = debtData ? total(debtData.weeklyBilled.slice(-12), (value) => value) : 0
        const debtForecast = debtData
            ? forecastDebt({
                  volume: volumeForecast,
                  weeklyBilled: debtData.weeklyBilled,
                  currentDebt: debtData.outstanding,
                  payDays: debtData.pay.current.days,
                  payCount: debtData.pay.current.count,
                  unitValue: qty12w > 0 && billed12w > 0 ? billed12w / qty12w : null,
                  limit: debtData.limit,
              })
            : null

        // ---------------------------------------------------------- dở dang
        const openOrders = orders.filter((order) => !CLOSED_STATUSES.includes(order.status))
        const pendingOrders = openOrders.filter((order) => !(order.kind === SalesOrderKind.LOT && order.status === SalesOrderStatus.CONFIRMED))
        const orderView = (order: (typeof orders)[number]) => ({
            id: order.id,
            orderNo: order.orderNo,
            orderDate: dateColumnKey(order.orderDate),
            kind: order.kind,
            status: order.status,
            qty: total(order.lines, (line) => num(line.orderedActualQty)),
            products: [...new Set(order.lines.map((line) => line.product.code))],
        })

        const attention = this.attention({
            today, customerStatus: customer.status, tradingUntil, tradingDaysLeft, rhythm, lots, debt: debtData,
            pendingReview: openOrders.filter((order) => order.status === SalesOrderStatus.PENDING_REVIEW).length,
            crossWeek: debtForecast?.ok ? debtForecast.crossWeek : null,
        })
        const insights = this.insights({
            today, change90, qty90, qtyPrevious90, changeYear, volume, debt: debtData,
            discountNow: discountOf(addDays(today, -90), today),
            discountBefore: discountOf(addDays(today, -180), addDays(today, -90)),
            limitChanges: canSeeDebt ? customer.creditHistories : [],
        })

        const ends = weekEnds(today)
        const series = debtData ? debtSeries(debtData.items, ends) : null
        return {
            today,
            access: { debt: canSeeDebt },
            customer: {
                id: customer.id,
                code: customer.code,
                name: customer.name,
                status: customer.status,
                taxCode: customer.taxCode,
                merchantRole,
                merchantLabel: merchantRole ? MERCHANT_LABELS[merchantRole] : null,
                groupName: customer.group?.name ?? customer.group?.code ?? null,
                billingAddress: customer.billingAddress,
                shippingAddress: customer.shippingAddress,
                contactPhone: customer.contactPhone,
                contactEmail: customer.contactEmail,
                note: customer.note,
                paymentTermDays: customer.paymentTermDays,
                firstDay,
                owners: { sales: customer.salesOwnerEmp, accounting: customer.accountingOwnerEmp, legal: customer.legalOwnerEmp },
                contacts: customer.contacts,
                bankAccounts: customer.bankAccounts,
            },
            contracts: { items: contracts, tradingUntil, tradingDaysLeft },
            headline: this.headline({ change90, attention, debt: debtData, rhythm, history, crossWeek: debtForecast?.ok ? debtForecast.crossWeek : null }),
            weeks: ends.map((end, index) => ({
                end,
                // Tuần trước ngày mua đầu tiên không phải "mua 0" mà là chưa có khách.
                qty: firstDay && end >= firstDay ? weekly[index] : null,
                debt: series?.[index].debt ?? null,
                overdue: series?.[index].overdue ?? null,
                limit: debtData?.limitAtDay(end) ?? null,
                payDays: debtData ? this.payDaysAt(debtData.items, end) : null,
            })),
            forecast: {
                volume: {
                    ok: volumeForecast.ok,
                    reason: volumeForecast.reason,
                    weeks: volumeForecast.weeks.map((week, index) => ({ end: addDays(today, (index + 1) * 7), ...week })),
                },
                debt: debtForecast
                    ? {
                          ok: debtForecast.ok,
                          reason: debtForecast.reason,
                          crossWeek: debtForecast.crossWeek,
                          crossDay: debtForecast.crossWeek ? addDays(today, debtForecast.crossWeek * 7) : null,
                          weeks: debtForecast.weeks.map((week, index) => ({ end: addDays(today, (index + 1) * 7), ...week })),
                      }
                    : null,
            },
            events: this.events({ today, orders: buyingOrders, contracts, returns, adjustments, histories: canSeeDebt ? customer.creditHistories : [], upcoming: debtData?.upcoming ?? [] }),
            activities: await this.activities(customerId, today, canSeeDebt, { orders, deliveries, returns, adjustments }),
            attention,
            insights,
            buying: {
                uom,
                hasOtherUom: byUom.size > 1,
                qty30: between(addDays(today, -30), today),
                qty90,
                qtyPrevious90,
                change90,
                changeYear,
                qty365: between(addDays(today, -365), today),
                returned365: -total(returnLines.filter((row) => row.day > addDays(today, -365)), (row) => row.qty),
                rhythm,
                products,
                warehouses: group((line) => line.warehouse).slice(0, 6),
                vehicles: [...trips.entries()].map(([plate, set]) => ({ plate, trips: set.size })).sort((a, b) => b.trips - a.trips).slice(0, 8),
                recentOrders: orders.slice(0, 10).map(orderView),
            },
            debt: debtData
                ? {
                      outstanding: debtData.outstanding,
                      overdue: debtData.overdue,
                      exposure: debtData.exposure,
                      limit: debtData.limit,
                      usePercent: debtData.limit ? (debtData.exposure / debtData.limit) * 100 : null,
                      aging: debtData.aging,
                      openItems: debtData.openItems,
                      openItemCount: debtData.openItemCount,
                      pay: debtData.pay,
                      receipts: debtData.receipts,
                      upcoming: debtData.upcoming,
                      payable: debtData.payable,
                  }
                : null,
            inProgress: {
                orders: pendingOrders.slice(0, 20).map(orderView),
                orderCount: pendingOrders.length,
                lots: lots.slice(0, 20),
                lotTotal: total(lots.filter((lot) => lot.uom === uom), (lot) => lot.remaining),
            },
        }
    }

    /**
     * Công ty được gì từ khách: lãi gộp 12 tháng, trừ lãi mất do khách nợ, và so với bình quân toàn
     * công ty 90 ngày. Tách riêng vì phải quét toàn bộ đơn, màn chính không phải chờ.
     */
    async profit(customerId: string, permissions: string[]) {
        const canSeeDebt = this.canSeeDebt(permissions)
        const today = dayKeyVn(new Date())
        const load = async (days: number, customerPartyId?: string) => {
            const dateFrom = addDays(today, -(days - 1))
            const [report, interest] = await Promise.all([
                this.managementReport.get({ customerPartyId, dateFrom, dateTo: today, dateBasis: 'DELIVERY_DATE', page: 1, limit: 10 }),
                canSeeDebt ? this.interest.report({ customerPartyId, fromDate: dateFrom, toDate: today }) : null,
            ])
            const lostInterest = interest ? num(interest.totals.lostInterest) : null
            const { revenue, cost, profit, deliveredQty, marginPercent, lossOrders, provisionalOrders, noCostOrders, orderCount } = report.summary
            return {
                dateFrom, dateTo: today, revenue, cost, profit, deliveredQty, marginPercent, lossOrders, provisionalOrders, noCostOrders, orderCount,
                // Có hàng đã xuất mà không có đồng giá vốn nào thì "lãi" chỉ là doanh thu, màn hình phải nói rõ.
                hasCost: cost > 0,
                lostInterest,
                missingRateDays: interest?.missingRate?.days ?? 0,
                netProfit: lostInterest == null ? null : profit - lostInterest,
                profitPerUnit: deliveredQty ? profit / deliveredQty : null,
                netPerUnit: deliveredQty && lostInterest != null ? (profit - lostInterest) / deliveredQty : null,
            }
        }
        const [year, recent, company] = await Promise.all([load(365, customerId), load(90, customerId), load(90)])
        return { year, recent, company }
    }

    private async loadCustomer(customerId: string) {
        const owner = { select: { id: true, fullName: true, phone: true } } as const
        const customer = await this.prisma.party.findFirst({
            where: { id: customerId, deletedAt: null },
            include: {
                group: { select: { code: true, name: true } },
                salesOwnerEmp: owner,
                accountingOwnerEmp: owner,
                legalOwnerEmp: owner,
                contacts: { select: { id: true, fullName: true, position: true, phone: true, email: true, isPrimary: true }, orderBy: { isPrimary: 'desc' } },
                bankAccounts: { where: { isActive: true }, select: { id: true, bankName: true, accountNo: true, accountName: true, isDefault: true }, orderBy: { isDefault: 'desc' } },
                creditHistories: { orderBy: { changedAt: 'asc' }, select: { changedAt: true, oldLimit: true, newLimit: true, tempLimit: true, tempFrom: true, tempTo: true, reason: true } },
                contracts: {
                    where: { deletedAt: null },
                    orderBy: { endDate: 'desc' },
                    select: { id: true, code: true, name: true, startDate: true, endDate: true, status: true, contractType: { select: { name: true, allowsTrading: true } } },
                },
            },
        })
        if (!customer) throw new NotFoundException({ code: 'CUSTOMER_NOT_FOUND', message: 'Không tìm thấy khách hàng.' })
        return customer
    }

    private loadDeliveries(customerId: string, since: Date) {
        return this.prisma.salesDelivery.findMany({
            where: { status: SalesDeliveryStatus.POSTED, salesOrder: { customerPartyId: customerId }, deliveredAt: { gte: since } },
            orderBy: { deliveredAt: 'desc' },
            select: {
                id: true,
                deliveryNo: true,
                deliveredAt: true,
                vehiclePlate: true,
                salesOrderId: true,
                warehouse: { select: { id: true, code: true, name: true } },
                lines: { select: { actualQty: true, orderLine: { select: { product: { select: { id: true, code: true, name: true, uom: true } } } } } },
            },
        })
    }

    private loadOrders(customerId: string, since: Date) {
        return this.prisma.salesOrder.findMany({
            where: { customerPartyId: customerId, OR: [{ orderDate: { gte: since } }, { status: { notIn: CLOSED_STATUSES } }] },
            orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }],
            select: {
                id: true,
                orderNo: true,
                orderDate: true,
                kind: true,
                status: true,
                createdAt: true,
                lines: {
                    select: { orderedActualQty: true, unitPrice: true, discountAmount: true, product: { select: { id: true, code: true, name: true, uom: true } } },
                },
            },
        })
    }

    private async loadLots(customerId: string, today: string) {
        const positions = await this.prisma.salesLotPosition.findMany({
            where: { orderLine: { salesOrder: { kind: SalesOrderKind.LOT, status: SalesOrderStatus.CONFIRMED, customerPartyId: customerId } } },
            select: {
                id: true,
                totalQty: true,
                issuedQty: true,
                adjustedQty: true,
                orderLine: {
                    select: {
                        product: { select: { code: true, name: true, uom: true } },
                        issueWarehouse: { select: { name: true } },
                        receivingWarehouseArea: { select: { name: true } },
                        salesOrder: { select: { id: true, orderNo: true, orderDate: true } },
                    },
                },
            },
        })
        return positions
            .map((row) => ({
                id: row.id,
                salesOrderId: row.orderLine.salesOrder.id,
                orderNo: row.orderLine.salesOrder.orderNo,
                orderDate: dateColumnKey(row.orderLine.salesOrder.orderDate),
                ageDays: diffDays(dateColumnKey(row.orderLine.salesOrder.orderDate), today),
                productCode: row.orderLine.product.code,
                uom: row.orderLine.product.uom as string,
                place: row.orderLine.issueWarehouse?.name ?? (row.orderLine.receivingWarehouseArea ? `Khu vực ${row.orderLine.receivingWarehouseArea.name}` : null),
                total: num(row.totalQty),
                remaining: num(row.totalQty) - num(row.issuedQty) - num(row.adjustedQty),
            }))
            .filter((row) => row.remaining > 0)
            .sort((a, b) => b.ageDays - a.ageDays)
    }

    private async loadDebt(customerId: string, today: string) {
        const [credit, rows, receipts, plans, party, limitParty, histories] = await Promise.all([
            this.checks.creditStatus(this.prisma, customerId),
            this.prisma.receivableOpenItem.findMany({
                where: { customerPartyId: customerId, settlementType: 'RECEIVABLE' },
                select: {
                    id: true,
                    status: true,
                    sourceType: true,
                    installmentNo: true,
                    dueDate: true,
                    outstandingAmount: true,
                    note: true,
                    legacyReference: true,
                    salesOrderId: true,
                    salesInvoice: {
                        select: {
                            invoiceNoInternal: true,
                            misaInvoiceNo: true,
                            salesOrderId: true,
                            withdrawalRequest: { select: { salesOrderId: true } },
                        },
                    },
                    entries: { select: { effectiveAt: true, amountDelta: true, type: true }, orderBy: { effectiveAt: 'asc' } },
                    allocations: {
                        where: { status: ReceivableAllocationStatus.ACTIVE },
                        select: { amountInItemCurrency: true, effectiveAt: true, allocatedAt: true },
                    },
                },
            }),
            this.prisma.customerReceipt.findMany({
                where: { customerPartyId: customerId, status: { in: [CustomerReceiptStatus.CONFIRMED, CustomerReceiptStatus.RECONCILED] } },
                orderBy: { receivedAt: 'desc' },
                take: 10,
                select: { id: true, amount: true, receivedAt: true, transferReference: true },
            }),
            this.paymentPlans.list({ customerPartyId: customerId, limit: 100 }),
            this.receivables.partyDebt({ partyId: customerId }),
            this.prisma.party.findUniqueOrThrow({ where: { id: customerId }, select: { creditLimit: true, tempLimit: true, tempFrom: true, tempTo: true } }),
            this.prisma.creditLimitHistory.findMany({ where: { customerId }, orderBy: { changedAt: 'asc' } }),
        ])

        const items: LedgerItem[] = rows.map((row) => {
            const open = row.entries.find((entry) => entry.type === 'OPEN')
            return {
                openDay: open ? dayKeyVn(open.effectiveAt) : null,
                dueDay: row.dueDate ? dateColumnKey(row.dueDate) : null,
                isOpeningBalance: row.sourceType === 'OPENING_BALANCE',
                entries: row.entries.map((entry) => ({ day: dayKeyVn(entry.effectiveAt), amount: num(entry.amountDelta) })),
                payments: row.allocations.map((allocation) => ({
                    day: dayKeyVn(allocation.effectiveAt ?? allocation.allocatedAt),
                    amount: num(allocation.amountInItemCurrency),
                })),
            }
        })
        const open = rows
            .filter((row) => row.status === 'OPEN' || row.status === 'PARTIALLY_SETTLED')
            .map((row) => {
                const dueDay = row.dueDate ? dateColumnKey(row.dueDate) : null
                const base = row.salesInvoice?.misaInvoiceNo ?? row.salesInvoice?.invoiceNoInternal ?? row.legacyReference ?? row.note ?? '—'
                return {
                    id: row.id,
                    documentNo: row.installmentNo > 1 ? `${base} (đợt ${row.installmentNo})` : base,
                    salesOrderId: row.salesOrderId ?? row.salesInvoice?.salesOrderId ?? row.salesInvoice?.withdrawalRequest?.salesOrderId ?? null,
                    dueDay,
                    overdueDays: dueDay && dueDay < today ? diffDays(dueDay, today) : 0,
                    outstanding: num(row.outstandingAmount),
                }
            })
            .sort((a, b) => (a.dueDay ?? '9999').localeCompare(b.dueDay ?? '9999'))
        const aged = (from: number, to: number) =>
            total(open.filter((row) => row.overdueDays >= from && row.overdueDays <= to), (row) => row.outstanding)

        // Sắp phải trả: khoản đã ra hóa đơn chưa tới hạn, cộng đợt của lịch thanh toán chưa ra hóa đơn.
        const upcoming = [
            ...open
                .filter((row) => row.dueDay && row.dueDay >= today)
                .map((row) => ({ day: row.dueDay!, amount: row.outstanding, label: row.documentNo, invoiced: true, salesOrderId: row.salesOrderId })),
            ...plans.items
                .map((row) => ({
                    day: row.dueDate,
                    amount: Math.max(0, num(row.expectedAmount) - num(row.invoicedAmount)),
                    label: `${row.orderNo} đợt ${row.installmentNo}/${row.installmentCount}`,
                    invoiced: false,
                    salesOrderId: row.salesOrderId as string | null,
                }))
                .filter((row) => row.amount >= 1 && row.day >= today),
        ].sort((a, b) => a.day.localeCompare(b.day))

        const payable = party[0] && num(party[0].payableOutstanding) > 0
            ? { outstanding: num(party[0].payableOutstanding), overdue: num(party[0].payableOverdue), net: num(party[0].netPosition) }
            : null
        return {
            items,
            weeklyBilled: bucketWeekly(
                rows
                    .filter((row) => row.sourceType !== 'OPENING_BALANCE')
                    .flatMap((row) => row.entries.filter((entry) => entry.type === 'OPEN'))
                    .map((entry) => ({ day: dayKeyVn(entry.effectiveAt), value: num(entry.amountDelta) })),
                today,
            ),
            outstanding: num(credit.receivableOutstanding),
            overdue: num(credit.overdueAmount),
            exposure: num(credit.exposure),
            limit: credit.limit == null ? null : num(credit.limit),
            limitAtDay: (day: string) => {
                const value = this.receivables.limitAt(limitParty, histories, new Date(`${day}T12:00:00+07:00`))
                return value == null ? null : num(value)
            },
            aging: { notDue: aged(0, 0), d1to30: aged(1, 30), d31to60: aged(31, 60), over60: aged(61, Number.MAX_SAFE_INTEGER) },
            openItems: open.slice(0, 20),
            openItemCount: open.length,
            oldestOverdueDays: Math.max(0, ...open.map((row) => row.overdueDays)),
            pay: {
                current: payStats(items, addDays(today, -90), today),
                previous: payStats(items, addDays(today, -181), addDays(today, -91)),
            },
            receipts: receipts.map((row) => ({ id: row.id, day: dayKeyVn(row.receivedAt), amount: num(row.amount), reference: row.transferReference })),
            upcoming: upcoming.slice(0, 20),
            /** Đợt trong lịch đã quá hạn mà chưa ra hóa đơn: không nằm trong nợ quá hạn của sổ. */
            planOverdue: total(
                plans.items.filter((row) => row.dueDate < today),
                (row) => Math.max(0, num(row.expectedAmount) - num(row.invoicedAmount)),
            ),
            due7: total(upcoming.filter((row) => diffDays(today, row.day) <= 7), (row) => row.amount),
            payable,
        }
    }

    /** Nhịp trả tại một thời điểm: bình quân 90 ngày trước đó, ít nhất 3 lần trả. */
    private payDaysAt(items: LedgerItem[], day: string) {
        const stats = payStats(items, addDays(day, -90), day)
        return stats.count >= 3 ? stats.days : null
    }

    /** Ngày cuối còn được lên đơn, nối các hợp đồng liền nhau (gia hạn sớm thì không báo sắp hết). */
    private tradingUntil(contracts: Array<{ allowsTrading: boolean; state: string; startDate: string; endDate: string }>, today: string) {
        const usable = contracts
            .filter((row) => row.allowsTrading && (row.state === 'Active' || row.state === 'Upcoming'))
            .sort((a, b) => a.startDate.localeCompare(b.startDate))
        let until: string | null = null
        for (const row of usable) {
            if (until == null ? row.startDate <= today : row.startDate <= addDays(until, 1)) {
                if (until == null || row.endDate > until) until = row.endDate
            }
        }
        return until
    }

    private attention(args: {
        today: string
        customerStatus: CustomerStatus
        tradingUntil: string | null
        tradingDaysLeft: number | null
        rhythm: ReturnType<typeof orderRhythm>
        lots: Array<{ remaining: number; ageDays: number; orderNo: string; salesOrderId: string }>
        debt: { overdue: number; oldestOverdueDays: number; exposure: number; limit: number | null; due7: number; planOverdue: number } | null
        pendingReview: number
        crossWeek: number | null
    }): Attention[] {
        const out: Attention[] = []
        const add = (code: string, level: Level, title: string, detail: string, path: string | null) => out.push({ code, level, title, detail, path })
        const { debt } = args

        if (args.customerStatus !== CustomerStatus.Active)
            add('STATUS', 'HIGH', args.customerStatus === CustomerStatus.Blacklisted ? 'Khách trong danh sách đen' : 'Khách đã ngừng hoạt động', 'Kiểm tra trước khi nhận thêm đơn.', null)
        if (!args.tradingUntil)
            add('CONTRACT', 'HIGH', 'Không có hợp đồng mua bán còn hiệu lực', 'Hệ thống không cho lên đơn mới.', '/contracts')
        else if (args.tradingDaysLeft! <= CONTRACT_WARN_DAYS)
            add('CONTRACT', 'MEDIUM', `Hợp đồng hết hạn ${dayText(args.tradingUntil)}`, `Còn ${args.tradingDaysLeft} ngày, chưa có hợp đồng nối tiếp.`, '/contracts')
        if (debt && debt.overdue >= 1)
            add('OVERDUE', 'HIGH', `Nợ quá hạn ${vnd(debt.overdue)}`, `Khoản lâu nhất quá ${debt.oldestOverdueDays} ngày.`, '/sales/receivables')
        if (debt?.limit != null && debt.exposure > debt.limit)
            add('LIMIT', 'HIGH', 'Đã vượt hạn mức', `Đang dùng ${vnd(debt.exposure)} trên hạn mức ${vnd(debt.limit)}, gồm cả đơn đã duyệt chưa xuất hóa đơn.`, '/sales/credit')
        else if (debt?.limit && debt.exposure >= debt.limit * 0.9)
            add('LIMIT', 'MEDIUM', `Hạn mức chỉ còn ${vnd(debt.limit - debt.exposure)}`, `Đã dùng ${Math.round((debt.exposure / debt.limit) * 100)}%.`, '/sales/credit')
        if (debt && debt.planOverdue >= 1)
            add('PLAN_OVERDUE', 'MEDIUM', `${vnd(debt.planOverdue)} theo lịch đã quá ngày, chưa xuất hóa đơn`, 'Đối chiếu lịch thanh toán với tiến độ rút hàng.', '/sales/payment-plans')
        if (debt && debt.due7 >= 1)
            add('DUE', 'MEDIUM', `${vnd(debt.due7)} đến hạn trong 7 ngày`, 'Nhắc khách trước ngày đến hạn.', '/sales/payment-plans')
        if (args.rhythm.isSilent)
            add('SILENT', 'MEDIUM', `Đã ${args.rhythm.silentDays} ngày không đặt hàng`, `Thường ${args.rhythm.typicalGap} ngày một lần. Nên gọi hỏi.`, null)
        if (args.crossWeek)
            add('FORECAST', 'MEDIUM', `Có thể vượt hạn mức sau khoảng ${args.crossWeek} tuần`, `Nếu giữ nguyên nhịp mua và trả, vào khoảng ${dayText(addDays(args.today, args.crossWeek * 7))}.`, null)
        if (args.pendingReview)
            add('REVIEW', 'MEDIUM', `${args.pendingReview} đơn đang chờ duyệt`, 'Mở danh sách duyệt để xử lý.', '/sales/approvals')
        const stale = args.lots.filter((lot) => lot.ageDays > STALE_LOT_DAYS)
        if (stale.length)
            add('LOT', 'LOW', `${stale.length} dòng hàng lô quá ${STALE_LOT_DAYS} ngày chưa rút hết`, `Lâu nhất là ${stale[0].orderNo}, ${stale[0].ageDays} ngày.`, `/sales/orders/${stale[0].salesOrderId}`)
        const rank: Record<Level, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 }
        return out.sort((a, b) => rank[a.level] - rank[b.level])
    }

    /** Điều rút ra từ quá khứ. Chỉ nói hai việc xảy ra trước/sau nhau, không khẳng định nguyên nhân. */
    private insights(args: {
        today: string
        change90: number | null
        qty90: number
        qtyPrevious90: number
        changeYear: number | null
        volume: Array<{ day: string; qty: number; productCode: string }>
        debt: { items: LedgerItem[]; pay: { current: ReturnType<typeof payStats>; previous: ReturnType<typeof payStats> } } | null
        discountNow: number | null
        discountBefore: number | null
        limitChanges: Array<{ changedAt: Date; oldLimit: Prisma.Decimal | null; newLimit: Prisma.Decimal | null }>
    }): Insight[] {
        const out: Insight[] = []
        if (args.change90 != null && Math.abs(args.change90) >= 5) {
            const up = args.change90 > 0
            const shift = productShift(args.volume, addDays(args.today, -90), addDays(args.today, -180)).find((row) => row.change > 0 === up)
            out.push({
                code: 'VOLUME',
                tone: up ? 'GOOD' : 'BAD',
                title: `Sản lượng ${up ? 'tăng' : 'giảm'} ${Math.abs(Math.round(args.change90))}% so với 90 ngày trước`,
                detail: `Từ ${qtyText(args.qtyPrevious90)} ${up ? 'lên' : 'xuống'} ${qtyText(args.qty90)}.${shift ? ` Thay đổi nhiều nhất ở ${shift.productCode}: ${shift.change > 0 ? '+' : ''}${qtyText(shift.change)}.` : ''}`,
            })
        }
        if (args.changeYear != null && Math.abs(args.changeYear) >= 5)
            out.push({
                code: 'YEAR',
                tone: args.changeYear > 0 ? 'GOOD' : 'BAD',
                title: `${args.changeYear > 0 ? 'Cao' : 'Thấp'} hơn cùng kỳ năm trước ${Math.abs(Math.round(args.changeYear))}%`,
                detail: 'So 90 ngày gần nhất với đúng 90 ngày đó của năm trước, đã loại yếu tố mùa vụ.',
            })
        const pay = args.debt?.pay
        if (pay && pay.current.count >= 3 && pay.previous.count >= 3) {
            const delta = pay.current.days! - pay.previous.days!
            if (Math.abs(delta) >= 3)
                out.push({
                    code: 'PAY',
                    tone: delta > 0 ? 'BAD' : 'GOOD',
                    title: `Trả ${delta > 0 ? 'chậm' : 'nhanh'} hơn ${Math.abs(Math.round(delta))} ngày`,
                    detail: `Bình quân từ ${Math.round(pay.previous.days!)} ngày thành ${Math.round(pay.current.days!)} ngày kể từ khi phát sinh nợ.`,
                })
        }
        const raise = [...args.limitChanges].reverse().find((row) => {
            const day = dayKeyVn(row.changedAt)
            return num(row.newLimit) > num(row.oldLimit) && diffDays(day, args.today) >= 60 && diffDays(day, args.today) <= 365
        })
        if (raise && args.debt) {
            const day = dayKeyVn(raise.changedAt)
            const before = payStats(args.debt.items, addDays(day, -90), addDays(day, -1))
            const after = payStats(args.debt.items, addDays(day, 1), addDays(day, 120) < args.today ? addDays(day, 120) : args.today)
            if (before.count >= 3 && after.count >= 3)
                out.push({
                    code: 'LIMIT',
                    tone: after.days! - before.days! >= 3 ? 'BAD' : 'NEUTRAL',
                    title: `Sau khi tăng hạn mức ngày ${dayText(day)}, khách trả sau ${Math.round(after.days!)} ngày`,
                    detail: `Trước đó là ${Math.round(before.days!)} ngày. Hai việc xảy ra nối nhau, chưa phải bằng chứng nguyên nhân.`,
                })
        }
        if (args.discountNow != null && args.discountBefore != null && Math.abs(args.discountNow - args.discountBefore) >= 10)
            out.push({
                code: 'DISCOUNT',
                tone: 'NEUTRAL',
                title: `Chiết khấu bình quân ${args.discountNow > args.discountBefore ? 'tăng' : 'giảm'} ${qtyText(Math.abs(args.discountNow - args.discountBefore))} đ mỗi đơn vị`,
                detail: `Từ ${qtyText(args.discountBefore)} thành ${qtyText(args.discountNow)} đ, so 90 ngày gần nhất với 90 ngày trước.`,
            })
        return out
    }

    private headline(args: {
        change90: number | null
        attention: Attention[]
        debt: { overdue: number; pay: { current: ReturnType<typeof payStats>; previous: ReturnType<typeof payStats> } } | null
        rhythm: ReturnType<typeof orderRhythm>
        history: number
        crossWeek: number | null
    }) {
        const high = args.attention.filter((row) => row.level === 'HIGH')
        const parts: string[] = []
        if (args.history <= 0) parts.push('Khách chưa lấy hàng lần nào')
        else if (args.history < 180) parts.push('Khách mới, chưa đủ 6 tháng dữ liệu để đánh giá xu hướng')
        else if (args.change90 != null)
            parts.push(
                Math.abs(args.change90) < 5
                    ? 'Mua ổn định'
                    : `Mua ${args.change90 > 0 ? 'tăng' : 'giảm'} ${Math.abs(Math.round(args.change90))}%`,
            )
        const pay = args.debt?.pay
        if (pay && pay.current.count >= 3 && pay.previous.count >= 3) {
            const delta = Math.round(pay.current.days! - pay.previous.days!)
            if (Math.abs(delta) >= 3) parts.push(`trả ${delta > 0 ? 'chậm' : 'nhanh'} hơn ${Math.abs(delta)} ngày`)
        }
        if (high.length) parts.push(high[0].title.charAt(0).toLowerCase() + high[0].title.slice(1))
        else if (args.crossWeek) parts.push(`khoảng ${args.crossWeek} tuần nữa có thể vượt hạn mức`)
        else if (args.rhythm.isSilent) parts.push(`đã ${args.rhythm.silentDays} ngày không đặt hàng`)
        if (!parts.length) parts.push('Chưa có giao dịch để đánh giá')
        const text = parts.join(', ')
        return { text: `${text.charAt(0).toUpperCase()}${text.slice(1)}.`, tone: high.length ? 'BAD' : args.attention.some((row) => row.level === 'MEDIUM') ? 'WARN' : 'GOOD' }
    }

    /** Mốc trên dải thời gian: chỉ việc hiếm và đáng nhớ, không phải mọi đơn. */
    private events(args: {
        today: string
        orders: Array<{ id: string; orderNo: string; orderDate: Date; kind: SalesOrderKind; lines: Array<{ orderedActualQty: Prisma.Decimal }> }>
        contracts: Array<{ code: string; startDate: string; endDate: string; allowsTrading: boolean; state: string }>
        returns: Array<{ returnNo: string; receivedAt: Date | null; salesOrderId: string }>
        adjustments: Array<{ adjustmentNo: string; decidedAt: Date | null; salesOrderId: string }>
        histories: Array<{ changedAt: Date; oldLimit: Prisma.Decimal | null; newLimit: Prisma.Decimal | null; tempLimit: Prisma.Decimal | null }>
        upcoming: Array<{ day: string; amount: number; label: string }>
    }): TimelineEvent[] {
        const from = addDays(args.today, -PAST_WEEKS * 7)
        const to = addDays(args.today, 26 * 7)
        const out: TimelineEvent[] = []
        for (const row of args.contracts.filter((item) => item.allowsTrading && ['Active', 'Upcoming', 'Expired'].includes(item.state))) {
            out.push({ day: row.startDate, type: 'CONTRACT', title: `Hợp đồng ${row.code} hiệu lực`, path: '/contracts', warning: false })
            out.push({ day: row.endDate, type: 'CONTRACT', title: `Hợp đồng ${row.code} hết hạn`, path: '/contracts', warning: true })
        }
        for (const row of args.histories)
            out.push({
                day: dayKeyVn(row.changedAt),
                type: 'LIMIT',
                title: num(row.oldLimit) !== num(row.newLimit) ? `Hạn mức ${vnd(num(row.oldLimit))} → ${vnd(num(row.newLimit))}` : `Hạn mức tạm ${vnd(num(row.tempLimit))}`,
                path: '/sales/credit',
                warning: false,
            })
        for (const row of args.orders.filter((order) => order.kind === SalesOrderKind.LOT))
            out.push({ day: dateColumnKey(row.orderDate), type: 'LOT', title: `Đơn lô ${row.orderNo}: ${qtyText(total(row.lines, (line) => num(line.orderedActualQty)))}`, path: `/sales/orders/${row.id}`, warning: false })
        for (const row of args.returns)
            if (row.receivedAt) out.push({ day: dayKeyVn(row.receivedAt), type: 'RETURN', title: `Trả hàng ${row.returnNo}`, path: `/sales/orders/${row.salesOrderId}`, warning: true })
        for (const row of args.adjustments)
            if (row.decidedAt) out.push({ day: dayKeyVn(row.decidedAt), type: 'ADJUSTMENT', title: `Điều chỉnh ${row.adjustmentNo}`, path: `/sales/orders/${row.salesOrderId}`, warning: false })
        for (const row of args.upcoming) out.push({ day: row.day, type: 'DUE', title: `Đến hạn ${vnd(row.amount)}: ${row.label}`, path: null, warning: false })
        return out.filter((row) => row.day >= from && row.day <= to).sort((a, b) => a.day.localeCompare(b.day))
    }

    private async activities(
        customerId: string,
        today: string,
        canSeeDebt: boolean,
        data: {
            orders: Array<{ id: string; orderNo: string; createdAt: Date; status: SalesOrderStatus; lines: Array<{ orderedActualQty: Prisma.Decimal; product: { code: string } }> }>
            deliveries: Array<{ deliveryNo: string; deliveredAt: Date | null; salesOrderId: string; warehouse: { name: string }; lines: Array<{ actualQty: Prisma.Decimal | null }> }>
            returns: Array<{ returnNo: string; receivedAt: Date | null; salesOrderId: string }>
            adjustments: Array<{ adjustmentNo: string; decidedAt: Date | null; salesOrderId: string; reason: string }>
        },
    ) {
        const since = new Date(`${addDays(today, -90)}T00:00:00+07:00`)
        const [invoices, receipts] = canSeeDebt
            ? await Promise.all([
                  this.prisma.salesInvoice.findMany({
                      where: { customerPartyId: customerId, status: { in: [SalesInvoiceStatus.ISSUED, SalesInvoiceStatus.REPLACED] }, issuedAt: { gte: since } },
                      orderBy: { issuedAt: 'desc' },
                      take: 40,
                      select: { invoiceNoInternal: true, misaInvoiceNo: true, issuedAt: true, grandTotal: true },
                  }),
                  this.prisma.customerReceipt.findMany({
                      where: { customerPartyId: customerId, status: { in: [CustomerReceiptStatus.CONFIRMED, CustomerReceiptStatus.RECONCILED] }, receivedAt: { gte: since } },
                      orderBy: { receivedAt: 'desc' },
                      take: 40,
                      select: { receivedAt: true, amount: true },
                  }),
              ])
            : [[], []]
        const out: Activity[] = []
        for (const row of data.orders)
            if (row.createdAt >= since && !NOT_BUYING_STATUSES.includes(row.status))
                out.push({
                    at: row.createdAt.toISOString(),
                    type: 'ORDER',
                    title: `Đặt ${row.orderNo}: ${row.lines.map((line) => `${qtyText(num(line.orderedActualQty))} ${line.product.code}`).join(', ')}`,
                    path: `/sales/orders/${row.id}`,
                })
        for (const row of data.deliveries)
            if (row.deliveredAt && row.deliveredAt >= since)
                out.push({ at: row.deliveredAt.toISOString(), type: 'DELIVERY', title: `Xuất ${qtyText(total(row.lines, (line) => num(line.actualQty)))} tại ${row.warehouse.name} (${row.deliveryNo})`, path: `/sales/orders/${row.salesOrderId}` })
        for (const row of data.returns)
            if (row.receivedAt && row.receivedAt >= since) out.push({ at: row.receivedAt.toISOString(), type: 'RETURN', title: `Trả hàng ${row.returnNo}`, path: `/sales/orders/${row.salesOrderId}` })
        for (const row of data.adjustments)
            if (row.decidedAt && row.decidedAt >= since) out.push({ at: row.decidedAt.toISOString(), type: 'ADJUSTMENT', title: `Duyệt điều chỉnh ${row.adjustmentNo}: ${row.reason}`, path: `/sales/orders/${row.salesOrderId}` })
        for (const row of invoices)
            out.push({ at: row.issuedAt!.toISOString(), type: 'INVOICE', title: `Hóa đơn ${row.misaInvoiceNo ?? row.invoiceNoInternal}: ${vnd(num(row.grandTotal))}`, path: '/sales/invoices' })
        for (const row of receipts) out.push({ at: row.receivedAt.toISOString(), type: 'RECEIPT', title: `Khách trả ${vnd(num(row.amount))}`, path: '/sales/receipts' })
        return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40)
    }
}
