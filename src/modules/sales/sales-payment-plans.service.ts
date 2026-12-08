import { Injectable } from '@nestjs/common'
import {
    Prisma,
    ReceivableAllocationStatus,
    ReceivableOpenItemStatus,
    SalesLotInvoiceMode,
    SalesOrderKind,
    SalesOrderStatus,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { ListSalesPaymentPlansQueryDto, PAYMENT_PLAN_STATUSES, PaymentPlanRowStatus } from './dto/sales-payment-plan.dto'
import { loadDefaultVat, PAYMENT_PLAN_LINE_SELECT, paymentPlanAmounts, paymentPlanOrderTotal } from './sales-payment-plan-amount'

/** Đơn chưa duyệt hoặc đã bỏ thì lịch chưa (không còn) hiệu lực. */
const INACTIVE_STATUSES: SalesOrderStatus[] = [
    SalesOrderStatus.DRAFT,
    SalesOrderStatus.PENDING_REVIEW,
    SalesOrderStatus.REJECTED,
    SalesOrderStatus.CANCELLED,
]

/** Coi là "sắp đến hạn" từ chừng này ngày trước hạn (kể cả đúng ngày đến hạn). */
export const PAYMENT_PLAN_DUE_SOON_DAYS = 3
/** Lệch dưới 1 đồng do làm tròn thì coi như đã đủ. */
const ROUNDING = new Prisma.Decimal(1)
const ZERO = new Prisma.Decimal(0)
const DAY = 86_400_000

const dateKey = (value: Date) => value.toISOString().slice(0, 10)
/** Ngày hôm nay theo giờ Việt Nam; dueDate là cột DATE nên so bằng chuỗi ngày. */
const todayKey = () => dateKey(new Date(Date.now() + 7 * 3_600_000))

/**
 * Màn "Kế hoạch thanh toán": mỗi đợt trong lịch của đơn lô đã duyệt là một dòng, kèm số đã xuất
 * hóa đơn và đã thu. Chỉ đọc — lịch sửa ở đơn bán, tiền ghi nhận ở màn Thu tiền.
 */
@Injectable()
export class SalesPaymentPlansService {
    constructor(private readonly prisma: PrismaService) {}

    async list(query: ListSalesPaymentPlansQueryDto) {
        const page = Math.max(query.page ?? 1, 1)
        const limit = Math.min(Math.max(query.limit ?? 20, 1), 100)
        const contains = query.keyword?.trim()
            ? { contains: query.keyword.trim(), mode: 'insensitive' as const }
            : undefined

        const [orders, fallbackVat] = await Promise.all([
            this.prisma.salesOrder.findMany({
                where: {
                    kind: SalesOrderKind.LOT,
                    status: { notIn: INACTIVE_STATUSES },
                    paymentPlans: { some: {} },
                    customerPartyId: query.customerPartyId ?? undefined,
                    ...(query.accountingOwnerEmpId
                        ? { customer: { accountingOwnerEmpId: query.accountingOwnerEmpId } }
                        : {}),
                    ...(contains
                        ? { OR: [{ orderNo: contains }, { customer: { code: contains } }, { customer: { name: contains } }] }
                        : {}),
                },
                select: {
                    id: true,
                    orderNo: true,
                    orderDate: true,
                    status: true,
                    lotInvoiceMode: true,
                    customer: {
                        select: {
                            id: true,
                            code: true,
                            name: true,
                            accountingOwnerEmp: { select: { id: true, code: true, fullName: true } },
                        },
                    },
                    lines: { select: PAYMENT_PLAN_LINE_SELECT },
                    paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
                },
            }),
            loadDefaultVat(this.prisma),
        ])
        const receivables = await this.receivablesByOrder(orders.map((order) => order.id))
        const today = todayKey()

        const rows = orders.flatMap((order) => {
            const plans = order.paymentPlans
            const planned = paymentPlanAmounts(plans, paymentPlanOrderTotal(order.lines, fallbackVat))
            const billed = plans.map(() => ZERO)
            const collected = plans.map(() => ZERO)
            for (const item of receivables.get(order.id) ?? []) {
                const index = this.installmentIndex(plans, item)
                // Đã xuất = đã thu + còn nợ: phần giảm do hóa đơn điều chỉnh/thay thế tự bị loại.
                billed[index] = billed[index].plus(item.collected).plus(item.outstanding)
                collected[index] = collected[index].plus(item.collected)
            }
            const billedTotal = billed.reduce((sum, value) => sum.plus(value), ZERO)
            // Không còn hóa đơn nào sẽ xuất thêm: số phải thu thật là số trên hóa đơn.
            const billingClosed =
                billedTotal.greaterThan(0) &&
                (order.status === SalesOrderStatus.COMPLETED || order.lotInvoiceMode === SalesLotInvoiceMode.ON_CONFIRMATION)

            return plans.map((plan, index) => {
                const expected = billingClosed ? billed[index] : Prisma.Decimal.max(planned[index], billed[index])
                const remaining = Prisma.Decimal.max(expected.minus(collected[index]), 0)
                const dueDate = dateKey(plan.dueDate)
                const daysToDue = Math.round((Date.parse(dueDate) - Date.parse(today)) / DAY)
                const status: PaymentPlanRowStatus = remaining.lessThan(ROUNDING)
                    ? 'PAID'
                    : daysToDue < 0
                      ? 'OVERDUE'
                      : daysToDue <= PAYMENT_PLAN_DUE_SOON_DAYS
                        ? 'DUE_SOON'
                        : 'UPCOMING'
                return {
                    id: plan.id,
                    salesOrderId: order.id,
                    orderNo: order.orderNo,
                    orderDate: dateKey(order.orderDate),
                    lotInvoiceMode: order.lotInvoiceMode,
                    customer: { id: order.customer.id, code: order.customer.code, name: order.customer.name },
                    accountant: order.customer.accountingOwnerEmp,
                    installmentNo: index + 1,
                    installmentCount: plans.length,
                    dueDate,
                    daysToDue,
                    percent: plan.percent?.toString() ?? null,
                    note: plan.note,
                    expectedAmount: expected.toString(),
                    invoicedAmount: billed[index].toString(),
                    collectedAmount: collected[index].toString(),
                    remainingAmount: remaining.toString(),
                    invoiceState: billed[index].isZero()
                        ? ('NONE' as const)
                        : billingClosed || billed[index].plus(ROUNDING).greaterThan(planned[index])
                          ? ('FULL' as const)
                          : ('PARTIAL' as const),
                    status,
                }
            })
        })

        const inRange = rows.filter(
            (row) => (!query.dueFrom || row.dueDate >= query.dueFrom) && (!query.dueTo || row.dueDate <= query.dueTo),
        )
        const counts = { ALL: inRange.length } as Record<'ALL' | PaymentPlanRowStatus, number>
        for (const status of PAYMENT_PLAN_STATUSES) counts[status] = inRange.filter((row) => row.status === status).length

        // Đợt còn phải thu lên trước, hạn gần trước; đợt đã thu đủ xuống cuối.
        const matched = (query.status ? inRange.filter((row) => row.status === query.status) : inRange).sort(
            (a, b) =>
                Number(a.status === 'PAID') - Number(b.status === 'PAID') ||
                a.dueDate.localeCompare(b.dueDate) ||
                a.orderNo.localeCompare(b.orderNo) ||
                a.installmentNo - b.installmentNo,
        )
        const sum = (key: 'expectedAmount' | 'collectedAmount' | 'remainingAmount') =>
            matched.reduce((total, row) => total.plus(row[key]), ZERO).toString()

        return {
            items: matched.slice((page - 1) * limit, page * limit),
            total: matched.length,
            page,
            limit,
            counts,
            totals: {
                expectedAmount: sum('expectedAmount'),
                collectedAmount: sum('collectedAmount'),
                remainingAmount: sum('remainingAmount'),
            },
        }
    }

    /** Khoản phải thu của đơn lô: từ hóa đơn cả lô hoặc hóa đơn của từng phiếu rút. */
    private async receivablesByOrder(orderIds: string[]) {
        const byOrder = new Map<
            string,
            Array<{ installmentNo: number; dueDate: string | null; outstanding: Prisma.Decimal; collected: Prisma.Decimal }>
        >()
        if (!orderIds.length) return byOrder
        const items = await this.prisma.receivableOpenItem.findMany({
            where: {
                status: { not: ReceivableOpenItemStatus.VOIDED },
                salesInvoice: {
                    OR: [{ salesOrderId: { in: orderIds } }, { withdrawalRequest: { salesOrderId: { in: orderIds } } }],
                },
            },
            select: {
                installmentNo: true,
                dueDate: true,
                outstandingAmount: true,
                salesInvoice: {
                    select: { salesOrderId: true, withdrawalRequest: { select: { salesOrderId: true } } },
                },
                allocations: {
                    where: { status: ReceivableAllocationStatus.ACTIVE },
                    select: { amountInItemCurrency: true },
                },
            },
        })
        for (const item of items) {
            const orderId = item.salesInvoice?.salesOrderId ?? item.salesInvoice?.withdrawalRequest?.salesOrderId
            if (!orderId) continue
            const list = byOrder.get(orderId) ?? []
            list.push({
                installmentNo: item.installmentNo,
                dueDate: item.dueDate ? dateKey(item.dueDate) : null,
                outstanding: new Prisma.Decimal(item.outstandingAmount),
                collected: item.allocations.reduce((sum, row) => sum.plus(row.amountInItemCurrency), ZERO),
            })
            byOrder.set(orderId, list)
        }
        return byOrder
    }

    /**
     * Khoản phải thu thuộc đợt nào: đúng số đợt và hạn; hóa đơn thay thế/điều chỉnh có thể mang
     * số đợt khác thì dò theo hạn; vẫn không khớp thì tính vào đợt cuối để không mất tiền.
     */
    private installmentIndex(plans: Array<{ dueDate: Date }>, item: { installmentNo: number; dueDate: string | null }) {
        const exact = plans[item.installmentNo - 1]
        if (exact && dateKey(exact.dueDate) === item.dueDate) return item.installmentNo - 1
        const byDate = plans.findIndex((plan) => dateKey(plan.dueDate) === item.dueDate)
        return byDate >= 0 ? byDate : plans.length - 1
    }
}
