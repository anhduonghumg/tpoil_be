import { PLAN_SUMMARY_INCLUDE } from 'src/modules/purchases/commercial-payments/payment-request-status'
import { Injectable, NotFoundException } from '@nestjs/common'
import {
    GoodsReceiptStatus,
    Prisma,
    PurchaseBizType,
    PurchaseOrderStatus,
    PurchaseOrderType,
    SupplierInvoiceStatus,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { COMMERCIAL_RETAIL_FLOW } from 'src/modules/workflow/flows/commercial-retail.flow'
import { openWorkflowTasks } from 'src/modules/workflow/open-tasks'
import { commercialPaymentTotals, OPEN_ITEM_WITH_PREPAY } from '../commercial-payments/order-payment-totals'
import { ListCommercialRetailQueryDto } from './dto/commercial-retail.dto'

const detailInclude = Prisma.validator<Prisma.PurchaseOrderInclude>()({
    supplier: { select: { id: true, code: true, name: true, taxCode: true, bankAccountNo: true } },
    contract: { select: { id: true, code: true, name: true, startDate: true, endDate: true } },
    lines: {
        orderBy: { lineNo: 'asc' },
        include: {
            product: { select: { id: true, code: true, name: true, uom: true } },
            receivingWarehouse: { select: { id: true, code: true, name: true } },
            plannedReceivingArea: { select: { id: true, code: true, name: true } },
        },
    },
    supplierInvoices: {
        where: { status: { not: SupplierInvoiceStatus.VOIDED } },
        orderBy: { invoiceDate: 'asc' },
        include: {
            // Bút trừ tiền trả trước theo đơn để biết phần tiền đã chi còn chờ hóa đơn.
            openItem: OPEN_ITEM_WITH_PREPAY,
            lines: {
                select: {
                    id: true,
                    purchaseOrderLineId: true,
                    actualQty: true,
                    netAmount: true,
                    taxAmount: true,
                },
            },
        },
    },
    termPaymentRequests: {
        orderBy: { createdAt: 'desc' },
        include: {
            plan: PLAN_SUMMARY_INCLUDE,
            supplierInvoice: { select: { id: true, invoiceNo: true, invoiceDate: true } },
            payments: {
                orderBy: { paidAt: 'desc' },
                include: {
                    sourceBankAccount: {
                        select: { id: true, bankCode: true, bankName: true, accountNo: true },
                    },
                },
            },
        },
    },
    // Bộ hồ sơ 4 mục (cùng bảng với hồ sơ TERM / đơn lô).
    termDossierItems: true,
    termDossierFiles: { orderBy: { createdAt: 'asc' } },
    receipts: {
        orderBy: [{ receiptDate: 'desc' }, { createdAt: 'desc' }],
        include: {
            warehouse: { select: { id: true, code: true, name: true } },
            lines: {
                orderBy: { lineNo: 'asc' },
                include: { product: { select: { id: true, code: true, name: true, uom: true } } },
            },
        },
    },
    salesOrder: {
        select: {
            id: true,
            orderNo: true,
            orderDate: true,
            status: true,
            note: true,
            customer: { select: { id: true, code: true, name: true } },
            lines: {
                orderBy: { lineNo: 'asc' },
                select: {
                    id: true,
                    productId: true,
                    orderedActualQty: true,
                    unitPrice: true,
                    discountAmount: true,
                    vehiclePlate: true,
                    driverName: true,
                    product: { select: { id: true, code: true, name: true, uom: true } },
                    receivingWarehouse: { select: { id: true, code: true, name: true } },
                },
            },
        },
    },
})

@Injectable()
export class CommercialRetailService {
    constructor(private readonly prisma: PrismaService) {}

    private quantityTotals(order: any) {
        const orderedQty = (order.lines ?? []).reduce(
            (sum: number, line: any) => sum + Number(line.orderedQty ?? 0),
            0,
        )
        const invoicedQty = (order.supplierInvoices ?? [])
            .filter((invoice: any) => invoice.status === SupplierInvoiceStatus.POSTED)
            .reduce(
                (sum: number, invoice: any) =>
                    sum +
                    (invoice.lines ?? []).reduce(
                        (lineSum: number, line: any) => lineSum + Number(line.actualQty ?? 0),
                        0,
                    ),
                0,
            )
        const receivedQty = (order.receipts ?? [])
            .filter((receipt: any) => receipt.status === GoodsReceiptStatus.CONFIRMED)
            .reduce(
                (sum: number, receipt: any) =>
                    sum +
                    (receipt.lines ?? []).reduce(
                        (lineSum: number, line: any) => lineSum + Number(line.actualQty ?? 0),
                        0,
                    ),
                0,
            )
        return {
            orderedQty,
            invoicedQty,
            receivedQty,
            remainingToReceive: Math.max(orderedQty - receivedQty, 0),
        }
    }

    /** Số tiền của đơn: dùng chung với mua lô (xem order-payment-totals.ts). */
    private paymentTotals(order: any) {
        return commercialPaymentTotals(order)
    }

    /**
     * Thứ tự bước: Duyệt → Thanh toán → Hóa đơn → Nhập kho. Thanh toán chạy riêng, đứng trước hóa đơn;
     * nhập kho làm được song song (hàng chờ hóa đơn mở bán khi có hóa đơn), nên nhãn ưu tiên việc tiền / hóa đơn còn dở.
     */
    private lifecycle(order: any) {
        if (order.status === PurchaseOrderStatus.CANCELLED) return 'CANCELLED'
        if (order.status === PurchaseOrderStatus.DRAFT) return 'PENDING_APPROVAL'

        const totals = this.quantityTotals(order)
        const payment = this.paymentTotals(order)
        const invoiced = totals.invoicedQty >= totals.orderedQty && totals.orderedQty > 0
        if (payment.isPaid && invoiced && totals.remainingToReceive <= 0) return 'COMPLETED'
        if (!payment.isPaid) return 'PENDING_PAYMENT'
        if (!invoiced) return 'PENDING_INVOICE'
        if (totals.receivedQty > 0) return 'RECEIVING'
        return 'READY_TO_RECEIVE'
    }

    /** Revenue from the customer order versus cost of the purchase order, excluding VAT. */
    private profitAndLoss(order: any) {
        const rows = new Map<
            string,
            {
                productId: string
                product: any
                orderedQty: number
                purchasedQty: number
                revenue: number
                cost: number
            }
        >()

        const rowFor = (productId: string, product: any) => {
            const existing = rows.get(productId)
            if (existing) return existing
            const created = {
                productId,
                product,
                orderedQty: 0,
                purchasedQty: 0,
                revenue: 0,
                cost: 0,
            }
            rows.set(productId, created)
            return created
        }

        for (const line of order.salesOrder?.lines ?? []) {
            const row = rowFor(line.productId, line.product)
            const qty = Number(line.orderedActualQty ?? 0)
            row.orderedQty += qty
            row.revenue +=
                qty * Math.max(Number(line.unitPrice ?? 0) - Number(line.discountAmount ?? 0), 0)
        }

        for (const line of order.lines ?? []) {
            const row = rowFor(line.productId, line.product)
            const qty = Number(line.orderedQty ?? 0)
            row.purchasedQty += qty
            row.cost +=
                qty * Math.max(Number(line.unitPrice ?? 0) - Number(line.discountAmount ?? 0), 0)
        }

        const items = [...rows.values()].map((row) => ({
            ...row,
            varianceQty: row.purchasedQty - row.orderedQty,
            profit: row.revenue - row.cost,
        }))
        const revenue = items.reduce((sum, row) => sum + row.revenue, 0)
        const cost = items.reduce((sum, row) => sum + row.cost, 0)
        const profit = revenue - cost

        return {
            items,
            revenue,
            cost,
            profit,
            marginPercent: revenue > 0 ? (profit / revenue) * 100 : 0,
            hasSalesOrder: Boolean(order.salesOrder),
        }
    }

    /** Order value excluding VAT, so the list can show something meaningful. */
    private orderValue(order: any) {
        return (order.lines ?? []).reduce(
            (sum: number, line: any) =>
                sum +
                Number(line.orderedQty ?? 0) *
                    Math.max(Number(line.unitPrice ?? 0) - Number(line.discountAmount ?? 0), 0),
            0,
        )
    }

    private mapOrder(order: any) {
        return {
            ...order,
            lifecycle: this.lifecycle(order),
            quantities: this.quantityTotals(order),
            payment: this.paymentTotals(order),
            orderValue: this.orderValue(order),
        }
    }

    /**
     * Danh sách đơn lẻ kèm số đếm từng tab. Trạng thái tính từ chứng từ nên lọc trong bộ nhớ.
     * Tab "Cần xử lý" (MINE) = đơn có việc đang mở của phòng người đang xem; RECEIVE = chờ / đang nhập kho.
     */
    async list(query: ListCommercialRetailQueryDto, departments: string[] = []) {
        const page = Math.max(query.page ?? 1, 1)
        const limit = Math.min(Math.max(query.limit ?? 20, 1), 100)
        const keyword = query.keyword?.trim()
        const where: Prisma.PurchaseOrderWhereInput = {
            orderType: PurchaseOrderType.SINGLE,
            bizType: PurchaseBizType.COMMERCIAL,
            supplierCustomerId: query.supplierCustomerId ?? undefined,
            orderDate: {
                gte: query.dateFrom ? new Date(query.dateFrom) : undefined,
                lte: query.dateTo ? new Date(`${query.dateTo}T23:59:59.999Z`) : undefined,
            },
            ...(keyword
                ? {
                      OR: [
                          { orderNo: { contains: keyword, mode: 'insensitive' } },
                          { supplier: { code: { contains: keyword, mode: 'insensitive' } } },
                          { supplier: { name: { contains: keyword, mode: 'insensitive' } } },
                          { salesOrder: { orderNo: { contains: keyword, mode: 'insensitive' } } },
                          { lines: { some: { product: { code: { contains: keyword, mode: 'insensitive' } } } } },
                      ],
                  }
                : {}),
        }
        const rows = await this.prisma.purchaseOrder.findMany({
            where,
            include: detailInclude,
            orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }],
            take: 1000,
        })
        const tasks = await openWorkflowTasks(this.prisma, COMMERCIAL_RETAIL_FLOW, rows.map((row) => row.id), departments)
        const items = rows.map((row) => ({ ...this.mapOrder(row), openTasks: tasks.get(row.id) ?? [] }))

        const mine = (item: (typeof items)[number]) => item.openTasks.some((task) => departments.includes(task.departmentKey))
        const isReceive = (item: (typeof items)[number]) => item.lifecycle === 'READY_TO_RECEIVE' || item.lifecycle === 'RECEIVING'
        const counts: Record<string, number> = { ALL: items.length, MINE: items.filter(mine).length, RECEIVE: items.filter(isReceive).length }
        for (const item of items) counts[item.lifecycle] = (counts[item.lifecycle] ?? 0) + 1

        const matching = items.filter((item) => {
            if (!query.lifecycle || query.lifecycle === 'ALL') return true
            if (query.lifecycle === 'MINE') return mine(item)
            if (query.lifecycle === 'RECEIVE') return isReceive(item)
            return item.lifecycle === query.lifecycle
        })
        return { items: matching.slice((page - 1) * limit, page * limit), total: matching.length, page, limit, counts }
    }

    async detail(id: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: {
                id,
                orderType: PurchaseOrderType.SINGLE,
                bizType: PurchaseBizType.COMMERCIAL,
            },
            include: detailInclude,
        })
        if (!order) throw new NotFoundException('COMMERCIAL_RETAIL_PURCHASE_NOT_FOUND')

        const tasks = await openWorkflowTasks(this.prisma, COMMERCIAL_RETAIL_FLOW, [order.id])
        return {
            ...order,
            lifecycle: this.lifecycle(order),
            quantities: this.quantityTotals(order),
            payment: this.paymentTotals(order),
            profitAndLoss: this.profitAndLoss(order),
            openTasks: tasks.get(order.id) ?? [],
        }
    }
}
