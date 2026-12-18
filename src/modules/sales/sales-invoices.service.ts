import {
    BadRequestException,
    ConflictException,
    Injectable,
    NotFoundException,
    ForbiddenException,
} from '@nestjs/common'
import {
    PaymentTermType,
    Prisma,
    PurchaseOrderStatus,
    SalesDeliveryStatus,
    SalesInvoiceAdjustmentDirection,
    SalesInvoiceDocumentType,
    SalesInvoiceStatus,
    SalesLotInvoiceMode,
    SalesOrderKind,
    SalesOrderStatus,
    InvoiceEnvironment,
    SalesWithdrawalStatus,
    SalesReconciliationStatus,
    SupplierInvoiceStatus,
    VatRateKind,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { DEFAULT_ADJUST_REPLACE_REASON, isValidAdjustReplaceReason } from 'src/infra/misa/adjust-replace-reasons'
import {
    MISA_SIGN_TYPES,
    MisaAdjustmentReference,
    MisaClientService,
    isRetryableMisaError,
    sealSecret,
    vatRateName,
} from 'src/infra/misa/misa-client.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { SALES_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import { ReceivablesService } from './receivables.service'
import { ScopedActor, SalesWarehouseScopeService } from './sales-warehouse-scope.service'
import { SalesOrderChecksService } from './sales-order-checks.service'
import {
    CancelSalesInvoiceDto,
    InvoiceSourceDto,
    ListSalesInvoicesQueryDto,
    ListUnissuedSalesInvoicesQueryDto,
    IssueSalesInvoiceDto,
    UpdateInvoiceProviderConfigDto,
    ReviewInvoiceChangeDto,
} from './dto/sales-invoice.dto'
import { createHash, randomUUID } from 'crypto'
import { filterUnissuedInvoices, invoiceColumnWhere } from './invoice-list-filters'
import { AccountingInventoryService } from 'src/modules/inventory/accounting-inventory.service'
import { accountingSnapshot, applyInvoiceAccountingEdits, invoiceSourceFingerprint } from './invoice-accounting-edits'

/**
 * Đơn lô xuất hóa đơn cả lô được lập từ lúc đơn đã duyệt cho tới khi rút xong — trong
 * suốt quãng đó đơn đi qua nhiều trạng thái giao hàng, hóa đơn vẫn là một.
 */
const invoiceableLotStatuses: SalesOrderStatus[] = [
    SalesOrderStatus.CONFIRMED,
    SalesOrderStatus.AWAITING_STOCK,
    SalesOrderStatus.PARTIALLY_RESERVED,
    SalesOrderStatus.RESERVED,
    SalesOrderStatus.WAREHOUSE_PROCESSING,
    SalesOrderStatus.PARTIALLY_DELIVERED,
    SalesOrderStatus.DELIVERED,
    SalesOrderStatus.AWAITING_RECONCILIATION,
    SalesOrderStatus.AWAITING_INVOICE,
]

const detailInclude = Prisma.validator<Prisma.SalesInvoiceInclude>()({
    customer: { select: { id: true, code: true, name: true, taxCode: true } },
    // Người bán cho bản in hóa đơn trong hệ thống — thông tin pháp nhân nằm ở Party.
    legalEntity: {
        select: {
            id: true,
            code: true,
            party: {
                select: {
                    name: true,
                    taxCode: true,
                    billingAddress: true,
                    bankAccountNo: true,
                },
            },
        },
    },
    accountantEmployee: { select: { id: true, code: true, fullName: true } },
    salesOrder: { select: { id: true, orderNo: true, orderDate: true, kind: true } },
    withdrawalRequest: { select: { id: true, requestNo: true, requestDate: true } },
    lines: {
        orderBy: { lineNo: 'asc' },
        include: { product: { select: { id: true, code: true, name: true, uom: true } } },
    },
    issuances: { orderBy: { startedAt: 'desc' }, take: 20 },
    receivableItems: {
        orderBy: { installmentNo: 'asc' },
        select: {
            id: true,
            installmentNo: true,
            originalAmount: true,
            outstandingAmount: true,
            status: true,
            dueDate: true,
        },
    },
    corrections: {
        // Nháp bỏ đi trước khi gửi MISA không phải chứng từ — không liệt kê.
        where: { NOT: { status: SalesInvoiceStatus.CANCELLED, issuedAt: null } },
        select: {
            id: true,
            invoiceNoInternal: true,
            misaInvoiceNo: true,
            documentType: true,
            adjustmentDirection: true,
            status: true,
            grandTotal: true,
            invoiceDate: true,
        },
        orderBy: { createdAt: 'asc' },
    },
    originalInvoice: {
        select: {
            id: true,
            invoiceNoInternal: true,
            misaInvoiceNo: true,
            invoiceDate: true,
            grandTotal: true,
            documentType: true,
            status: true,
        },
    },
    salesOrderAdjustment: { select: { id: true, adjustmentNo: true, reason: true } },
    // Bản trên CQT lấy về qua MISA meInvoice Bot (màn Hóa đơn đầu ra), nếu đã khớp.
    cqt: {
        select: {
            id: true,
            status: true,
            match: true,
            attention: true,
            cqtCode: true,
            sourceStatus: true,
            discrepancies: true,
            matchedAt: true,
        },
    },
})

type InvoiceDraftLine = {
    salesOrderLineId: string
    salesDeliveryLineId: string | null
    productId: string
    description: string
    uom: string
    qty: Prisma.Decimal
    unitPrice: Prisma.Decimal
    discountAmount: Prisma.Decimal
    taxRate: Prisma.Decimal | null
    /** Nhãn gửi cho MISA ("10%", "KCT"). Null = suy từ con số như trước. */
    taxRateName: string | null
    netAmount: Prisma.Decimal
    taxAmount: Prisma.Decimal
    lineTotal: Prisma.Decimal
}

/** Phần của một dòng thuế mà bước lập hóa đơn cần tới. */
type VatRateSource = { rate: Prisma.Decimal; isExempt: boolean; kind?: VatRateKind }

/** Dòng thuế đã chọn trên dòng đơn bán, đúng phần mà bước lập hóa đơn cần. */
type OrderLineVat = {
    taxRate: Prisma.Decimal | null
    vatRate?: VatRateSource | null
}

/** Chỉ những cột của VatRate mà bước lập hóa đơn dùng tới. */
const VAT_RATE_SELECT = { select: { rate: true, isExempt: true, kind: true } } as const

/**
 * Thuế của một dòng hóa đơn.
 *
 * Dòng thuế đã chọn là nguồn sự thật: con số trần không phân biệt được "không chịu thuế"
 * (KCT) với "thuế suất 0%" — hai nghiệp vụ khác nhau nhưng cùng ra 0. Dòng nào chưa gắn
 * dòng thuế thì giữ nguyên hành vi cũ, để đơn nhập từ trước không đổi số.
 *
 * Nhãn dựng bằng vatRateName để thuế suất lạ bị chặn ngay lúc dựng nháp, chứ không đợi
 * MISA từ chối sau khi đã tiêu mất một số hóa đơn.
 */
export function vatOf(orderLine: OrderLineVat, fallback: VatRateSource | null) {
    // Mặc định chỉ đỡ cho dòng KHÔNG nói gì về thuế. Dòng đã ghi sẵn con số thì giữ
    // nguyên con số đó — đơn cũ nhập tay không được đổi vì một cài đặt sau này.
    const vat = orderLine.vatRate ?? (orderLine.taxRate == null ? fallback : null)
    if (!vat) {
        const rate = orderLine.taxRate == null ? null : new Prisma.Decimal(orderLine.taxRate)
        return { taxRate: rate, taxRateName: null as string | null }
    }
    // KCT / KKKNT / KTPVDC / KTGTT: tiền thuế 0, nhãn hóa đơn đúng theo loại.
    if (vat.kind && vat.kind !== VatRateKind.RATE) return { taxRate: null, taxRateName: vat.kind as string }
    if (vat.isExempt) return { taxRate: null, taxRateName: vatRateName(null) }
    // VatRate.rate lưu theo phần trăm (10.00), còn dòng đơn lưu theo phân số (0.1).
    const rate = new Prisma.Decimal(vat.rate).div(100)
    return { taxRate: rate, taxRateName: vatRateName(rate.toString()) }
}

export type InvoiceCorrectionBuyer = {
    name?: string | null
    taxCode?: string | null
    address?: string | null
    email?: string | null
}

/** Yêu cầu lập hóa đơn điều chỉnh / thay thế từ màn hóa đơn, lưu trên phiếu DCBH chờ duyệt. */
export type InvoiceCorrectionRequest = {
    mode: 'ADJUSTMENT' | 'REPLACEMENT'
    sourceInvoiceId: string
    reason: string
    /** Mã lý do theo quy định CQT (adjust-replace-reasons.ts). */
    reasonCode?: number | null
    agreementNo?: string | null
    /** "YYYY-MM-DD" */
    agreementDate?: string | null
    buyer?: InvoiceCorrectionBuyer
}

export function parseCorrectionRequest(value: Prisma.JsonValue | null | undefined): InvoiceCorrectionRequest | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const row = value as Record<string, any>
    if (row.mode !== 'ADJUSTMENT' && row.mode !== 'REPLACEMENT') return null
    return row as InvoiceCorrectionRequest
}

/** Người mua sửa trên hóa đơn thay thế; ô bỏ trống thì giữ như hóa đơn cũ. */
function buyerOf(
    source: { buyerName: string; buyerTaxCode: string | null; buyerAddress: string | null; buyerEmail: string | null },
    buyer?: InvoiceCorrectionBuyer,
) {
    const pick = (value: string | null | undefined, fallback: string | null) =>
        value === undefined || value === null ? fallback : value.trim() || null
    return {
        buyerName: pick(buyer?.name, source.buyerName) ?? source.buyerName,
        buyerTaxCode: pick(buyer?.taxCode, source.buyerTaxCode),
        buyerAddress: pick(buyer?.address, source.buyerAddress),
        buyerEmail: pick(buyer?.email, source.buyerEmail),
    }
}

/**
 * Output invoices through MISA meInvoice (spec v1.2 §10).
 *
 * Duplicate protection has three layers: a partial unique index (one live ORIGINAL per
 * commercial document), a unique MISA transaction id, and a query-first retry that asks MISA
 * whether the key already produced an invoice before publishing again.
 */
@Injectable()
export class SalesInvoicesService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly misa: MisaClientService,
        private readonly events: SalesWorkflowEventsService,
        private readonly receivables: ReceivablesService,
        private readonly notificationOutbox: NotificationOutboxService,
        private readonly checks: SalesOrderChecksService,
        private readonly accountingInventory: AccountingInventoryService,
    ) {}

    private async nextInvoiceNo(tx: Prisma.TransactionClient, date: Date) {
        const year = String(date.getUTCFullYear()).slice(-2)
        const month = String(date.getUTCMonth() + 1).padStart(2, '0')
        const period = `${year}${month}`
        const sequence = await tx.documentSequence.upsert({
            where: { moduleCode_period: { moduleCode: 'SALES_INVOICE', period } },
            create: { moduleCode: 'SALES_INVOICE', period, currentNo: 1 },
            update: { currentNo: { increment: 1 } },
        })
        return `HD${period}${String(sequence.currentNo).padStart(5, '0')}`
    }

    /**
     * Tổng dự kiến để kế toán thấy ngay ở danh sách chưa xuất HĐ. Hóa đơn nháp vẫn được
     * dựng lại từ dữ liệu thực xuất trước khi lưu, nên đây không thay thế bước kiểm tra đó.
     *
     * `discountAmount` của dòng đơn bán là CK trên mỗi đơn vị. Giá hiển thị cho kế toán
     * phải là giá sau CK; thuế mặc định lấy từ đúng cấu hình môi trường đang phát hành,
     * giống `buildDraft`, để danh sách không lệch với hộp xem trước.
     */
    private summarizeUnissuedLines(
        lines: Array<{
            qty: Prisma.Decimal
            unitPrice: Prisma.Decimal
            discountAmount: Prisma.Decimal
            transportFeeUnitPrice?: Prisma.Decimal | null
            taxRate: Prisma.Decimal | null
            vatRate?: VatRateSource | null
            productCode: string | null
        }>,
        fallbackVat: VatRateSource | null,
    ) {
        const netUnitPrices = new Set<string>()
        const paymentUnitPrices = new Set<string>()
        const taxRateNames = new Set<string>()
        const estimatedLines: Array<{
            productCode: string | null; qty: string; discountUnitPrice: string;
            netUnitPrice: string; paymentUnitPrice: string; taxRateName: string; lineTotal: string;
        }> = []
        const total = lines.reduce((sum, line) => {
            // CPVC không vào giá: CK chốt đã là chiết khấu cuối cùng.
            const netUnitPrice = new Prisma.Decimal(line.unitPrice).minus(line.discountAmount)
            const net = line.qty.mul(netUnitPrice)
            const { taxRate, taxRateName } = vatOf(line, fallbackVat)
            const tax = taxRate ? net.mul(taxRate) : new Prisma.Decimal(0)
            const paymentUnitPrice = taxRate
                ? netUnitPrice.plus(netUnitPrice.mul(taxRate))
                : netUnitPrice

            netUnitPrices.add(netUnitPrice.toString())
            paymentUnitPrices.add(paymentUnitPrice.toString())
            taxRateNames.add(taxRateName ?? (taxRate == null ? 'KCT' : `${taxRate.mul(100).toString()}%`))
            estimatedLines.push({
                productCode: line.productCode,
                qty: line.qty.toString(),
                discountUnitPrice: line.discountAmount.toString(),
                netUnitPrice: netUnitPrice.toString(),
                paymentUnitPrice: paymentUnitPrice.toString(),
                taxRateName: taxRateName ?? (taxRate == null ? 'KCT' : `${taxRate.mul(100).toString()}%`),
                lineTotal: net.plus(tax).toString(),
            })
            return sum.plus(net).plus(tax)
        }, new Prisma.Decimal(0))
        return {
            itemCodes: [...new Set(lines.map((line) => line.productCode).filter((code): code is string => !!code))],
            estimatedQty: lines
                .reduce((sum, line) => sum.plus(line.qty), new Prisma.Decimal(0))
                .toString(),
            // Giữ giá gốc để tương thích API cũ; UI dùng giá sau CK bên dưới.
            estimatedUnitPrices: [
                ...new Set(
                    lines.map((line) => new Prisma.Decimal(line.unitPrice).toString()),
                ),
            ],
            // Không bình quân các dòng khác giá thành một con số không có thật trên chứng từ.
            estimatedNetUnitPrices: [...netUnitPrices],
            estimatedPaymentUnitPrices: [...paymentUnitPrices],
            estimatedTaxRateNames: [...taxRateNames],
            estimatedGrandTotal: total.toString(),
            estimatedLines,
        }
    }

    /**
     * Builds the invoice content from what actually left the warehouse — never from what was
     * ordered — and refuses if the document is not ready to be billed.
     */
    /**
     * Hóa đơn cho cả lô, lập ngay sau khi đơn được duyệt (mẫu "ĐƠN ĐẶT HÀNG LÔ" với
     * thời gian xuất hóa đơn = ngay sau khi xác nhận đơn hàng).
     *
     * Không có lệnh xuất nào để dựa vào, cũng không có gì để đối soát — hàng chưa rời
     * kho. Vì thế dòng hóa đơn lấy thẳng từ dòng đơn và không gắn salesDeliveryLineId.
     */
    /**
     * Thuế suất mặc định của môi trường đang phát hành, lấy từ màn cấu hình xuất hóa đơn.
     * Chưa đặt thì dòng nào không tự chọn thuế sẽ đi ra thành "không chịu thuế".
     */
    private async defaultVat(db: Prisma.TransactionClient | PrismaService) {
        const config = await db.invoiceProviderConfig.findFirst({
            where: { active: true },
            select: { defaultVatRate: { select: { rate: true, isExempt: true, kind: true } } },
        })
        return config?.defaultVatRate ?? null
    }

    private async buildWholeLotDraft(
        db: Prisma.TransactionClient | PrismaService,
        salesOrderId: string,
    ) {
        const order = await db.salesOrder.findUniqueOrThrow({
            where: { id: salesOrderId },
            include: {
                customer: {
                    select: {
                        id: true,
                        name: true,
                        taxCode: true,
                        billingAddress: true,
                        contactEmail: true,
                        accountingOwnerEmpId: true,
                    },
                },
                lines: {
                    orderBy: { lineNo: 'asc' },
                    include: {
                        product: { select: { id: true, name: true, uom: true } },
                        vatRate: VAT_RATE_SELECT,
                    },
                },
                paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
            },
        })

        // Chỉ lập được sau khi đơn đã qua kiểm duyệt: hóa đơn ra trước hàng, nên giá và
        // hạn mức phải được chốt trước đó.
        if (!invoiceableLotStatuses.includes(order.status)) {
            throw new BadRequestException({
                code: 'INVOICE_LOT_NOT_CONFIRMED',
                message: `Đơn lô đang ở trạng thái ${order.status} — phải được duyệt trước khi xuất hóa đơn cả lô.`,
            })
        }

        const fallbackVat = await this.defaultVat(db)
        const lines: InvoiceDraftLine[] = []
        let subtotal = new Prisma.Decimal(0)
        let discountTotal = new Prisma.Decimal(0)
        let taxTotal = new Prisma.Decimal(0)

        for (const orderLine of order.lines) {
            const qty = new Prisma.Decimal(orderLine.orderedActualQty)
            if (!qty.greaterThan(0)) continue
            const unitPrice = /* CPVC không vào giá — CK chốt là cuối cùng. */ new Prisma.Decimal(orderLine.unitPrice)
            const gross = qty.mul(unitPrice)
            const discount = new Prisma.Decimal(orderLine.discountAmount).mul(qty)
            const netAmount = gross.minus(discount)
            const { taxRate, taxRateName } = vatOf(orderLine, fallbackVat)
            const taxAmount = taxRate ? netAmount.mul(taxRate) : new Prisma.Decimal(0)

            lines.push({
                salesOrderLineId: orderLine.id,
                salesDeliveryLineId: null,
                productId: orderLine.productId,
                description: orderLine.product.name,
                uom: orderLine.product.uom,
                qty,
                unitPrice,
                discountAmount: discount,
                taxRate,
                taxRateName,
                netAmount,
                taxAmount,
                lineTotal: netAmount.plus(taxAmount),
            })
            subtotal = subtotal.plus(gross)
            discountTotal = discountTotal.plus(discount)
            taxTotal = taxTotal.plus(taxAmount)
        }
        if (!lines.length) {
            throw new BadRequestException({
                code: 'INVOICE_NO_BILLABLE_LINE',
                message: 'Đơn lô không có dòng nào để lập hóa đơn.',
            })
        }

        return {
            order,
            lines,
            totals: {
                subtotal,
                discountTotal,
                taxTotal,
                grandTotal: subtotal.minus(discountTotal).plus(taxTotal),
            },
        }
    }

    /**
     * Đơn đối ứng chỉ cần đơn mua đã duyệt và khóa giá. Hóa đơn đầu vào có thể
     * đến sau; khi đó kế toán được cảnh báo rằng giá vốn/lãi vẫn là tạm tính.
     */
    private async dayTradePurchaseReadiness(
        db: Prisma.TransactionClient | PrismaService,
        salesOrderId: string,
    ) {
        const activePurchaseStatuses: PurchaseOrderStatus[] = [
            PurchaseOrderStatus.APPROVED,
            PurchaseOrderStatus.IN_PROGRESS,
            PurchaseOrderStatus.COMPLETED,
        ]
        const order = await db.salesOrder.findUnique({
            where: { id: salesOrderId },
            select: {
                kind: true,
                approvedAt: true,
                lines: {
                    orderBy: { lineNo: 'asc' },
                    select: {
                        lineNo: true,
                        orderedActualQty: true,
                        purchaseAllocations: {
                            where: {
                                purchaseOrderLine: {
                                    purchaseOrder: { status: { in: activePurchaseStatuses } },
                                },
                            },
                            select: {
                                allocatedQty: true,
                                purchaseOrderLine: {
                                    select: {
                                        orderedQty: true,
                                        unitPrice: true,
                                        supplierInvoiceLines: {
                                            where: { invoice: { status: SupplierInvoiceStatus.POSTED } },
                                            select: { actualQty: true },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        })
        if (!order || order.kind !== SalesOrderKind.DAY_TRADE) return null
        if (!order.approvedAt) {
            throw new BadRequestException({
                code: 'DAY_TRADE_NOT_APPROVED',
                message: 'Đơn đối ứng phải được duyệt trước khi lập hóa đơn bán.',
            })
        }

        const incompleteLines: number[] = []
        const missingPriceLines: number[] = []
        let allAllocatedQtyInvoiced = true
        for (const line of order.lines) {
            const allocated = line.purchaseAllocations.reduce(
                (sum, row) => sum.plus(row.allocatedQty),
                new Prisma.Decimal(0),
            )
            if (allocated.lessThan(line.orderedActualQty)) incompleteLines.push(line.lineNo)
            if (line.purchaseAllocations.some((row) => !row.purchaseOrderLine.unitPrice?.greaterThan(0))) {
                missingPriceLines.push(line.lineNo)
            }
            for (const allocation of line.purchaseAllocations) {
                const invoicedQty = allocation.purchaseOrderLine.supplierInvoiceLines.reduce(
                    (sum, invoiceLine) => sum.plus(invoiceLine.actualQty ?? 0),
                    new Prisma.Decimal(0),
                )
                // Invoice line is tied to the purchase line, not to an individual sales
                // allocation. Treat cost as final only when that whole purchase line is invoiced.
                if (invoicedQty.lessThan(allocation.purchaseOrderLine.orderedQty)) {
                    allAllocatedQtyInvoiced = false
                }
            }
        }
        if (incompleteLines.length) {
            throw new BadRequestException({
                code: 'DAY_TRADE_PURCHASE_NOT_FULLY_ALLOCATED',
                message: `Đơn mua đối ứng chưa đặt đủ lượng cho dòng ${incompleteLines.join(', ')}.`,
                detail: { lineNos: incompleteLines },
            })
        }
        if (missingPriceLines.length) {
            throw new BadRequestException({
                code: 'DAY_TRADE_PURCHASE_PRICE_REQUIRED',
                message: `Đơn mua đối ứng chưa chốt giá ở dòng ${missingPriceLines.join(', ')}.`,
                detail: { lineNos: missingPriceLines },
            })
        }
        return { hasPostedSupplierInvoice: allAllocatedQtyInvoiced }
    }

    private async buildDayTradeDraft(
        db: Prisma.TransactionClient | PrismaService,
        salesOrderId: string,
    ) {
        const readiness = await this.dayTradePurchaseReadiness(db, salesOrderId)
        const draft = await this.buildWholeLotDraft(db, salesOrderId)
        return {
            ...draft,
            warnings: readiness?.hasPostedSupplierInvoice
                ? []
                : [{
                      code: 'PURCHASE_INVOICE_PENDING',
                      message: 'Chưa có hóa đơn đầu vào đã ghi sổ. Giá vốn và lãi của đơn đối ứng hiện là tạm tính.',
                      costStatus: 'PROVISIONAL',
                  }],
        }
    }

    /** Build an invoice before warehouse issue from quantities already reserved by approval. */
    private async buildReservedDraft(
        db: Prisma.TransactionClient | PrismaService,
        source: InvoiceSourceDto,
    ) {
        let orderId = source.salesOrderId
        let requestedLines: Array<{
            requestLineId: string | null
            orderLineId: string
            qty: Prisma.Decimal
        }> = []

        if (source.withdrawalRequestId) {
            const request = await db.salesLotWithdrawalRequest.findUniqueOrThrow({
                where: { id: source.withdrawalRequestId },
                include: { lines: { orderBy: { lineNo: 'asc' } } },
            })
            if (!request.salesOrderId || !request.approvedAt) {
                throw new BadRequestException({
                    code: 'INVOICE_WITHDRAWAL_NOT_APPROVED',
                    message: 'Phiếu rút phải được duyệt trước khi lập hóa đơn.',
                })
            }
            orderId = request.salesOrderId
            requestedLines = request.lines.map((line) => {
                if (!line.salesOrderLineId) {
                    throw new BadRequestException({
                        code: 'INVOICE_WITHDRAWAL_SOURCE_MISSING',
                        message: `Dòng ${line.lineNo} chưa xác định được dòng đơn lô nguồn.`,
                    })
                }
                return {
                    requestLineId: line.id,
                    orderLineId: line.salesOrderLineId,
                    qty: new Prisma.Decimal(line.requestedQty),
                }
            })
        }

        if (!orderId) {
            throw new BadRequestException({
                code: 'INVOICE_SOURCE_INVALID',
                message: 'Không xác định được đơn bán nguồn của hóa đơn.',
            })
        }
        const order = await db.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: {
                customer: {
                    select: {
                        id: true,
                        name: true,
                        taxCode: true,
                        billingAddress: true,
                        contactEmail: true,
                        accountingOwnerEmpId: true,
                    },
                },
                lines: {
                    orderBy: { lineNo: 'asc' },
                    include: {
                        product: { select: { id: true, name: true, uom: true } },
                        vatRate: VAT_RATE_SELECT,
                    },
                },
                paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
            },
        })
        if (!source.withdrawalRequestId) {
            if (!order.approvedAt) {
                throw new BadRequestException({
                    code: 'INVOICE_ORDER_NOT_APPROVED',
                    message: 'Đơn bán phải được duyệt trước khi lập hóa đơn.',
                })
            }
            requestedLines = order.lines.map((line) => ({
                requestLineId: null,
                orderLineId: line.id,
                qty: new Prisma.Decimal(line.orderedActualQty),
            }))
        }

        const reservationLines = await db.inventoryReservationLine.findMany({
            where: {
                activeActualQty: { gt: 0 },
                reservation: source.withdrawalRequestId
                    ? { withdrawalRequestId: source.withdrawalRequestId }
                    : { salesOrderId: orderId, withdrawalRequestId: null },
            },
            select: {
                salesOrderLineId: true,
                withdrawalRequestLineId: true,
                activeActualQty: true,
            },
        })

        const fallbackVat = await this.defaultVat(db)
        const lines: InvoiceDraftLine[] = []
        let subtotal = new Prisma.Decimal(0)
        let discountTotal = new Prisma.Decimal(0)
        let taxTotal = new Prisma.Decimal(0)
        for (const requested of requestedLines) {
            const orderLine = order.lines.find((line) => line.id === requested.orderLineId)
            if (!orderLine) {
                throw new BadRequestException({
                    code: 'INVOICE_ORDER_LINE_NOT_FOUND',
                    message: 'Không tìm thấy dòng đơn bán nguồn của hóa đơn.',
                })
            }
            const held = reservationLines
                .filter((line) =>
                    requested.requestLineId
                        ? line.withdrawalRequestLineId === requested.requestLineId
                        : line.salesOrderLineId === requested.orderLineId,
                )
                .reduce((sum, line) => sum.plus(line.activeActualQty), new Prisma.Decimal(0))
            if (held.lessThan(requested.qty)) {
                throw new BadRequestException({
                    code: 'INVOICE_RESERVED_QTY_INSUFFICIENT',
                    message: `Dòng ${orderLine.lineNo} mới giữ ${held.toString()}, chưa đủ ${requested.qty.toString()} để lập hóa đơn trước xuất kho.`,
                    detail: {
                        salesOrderLineId: orderLine.id,
                        reservedQty: held.toString(),
                        invoiceQty: requested.qty.toString(),
                    },
                })
            }

            const qty = requested.qty
            const unitPrice = /* CPVC không vào giá — CK chốt là cuối cùng. */ new Prisma.Decimal(orderLine.unitPrice)
            const gross = qty.mul(unitPrice)
            const discount = new Prisma.Decimal(orderLine.discountAmount).mul(qty)
            const netAmount = gross.minus(discount)
            const { taxRate, taxRateName } = vatOf(orderLine, fallbackVat)
            const taxAmount = taxRate ? netAmount.mul(taxRate) : new Prisma.Decimal(0)
            lines.push({
                salesOrderLineId: orderLine.id,
                salesDeliveryLineId: null,
                productId: orderLine.productId,
                description: orderLine.product.name,
                uom: orderLine.product.uom,
                qty,
                unitPrice,
                discountAmount: discount,
                taxRate,
                taxRateName,
                netAmount,
                taxAmount,
                lineTotal: netAmount.plus(taxAmount),
            })
            subtotal = subtotal.plus(gross)
            discountTotal = discountTotal.plus(discount)
            taxTotal = taxTotal.plus(taxAmount)
        }
        if (!lines.length) {
            throw new BadRequestException({
                code: 'INVOICE_NO_BILLABLE_LINE',
                message: 'Không có dòng đã giữ hàng nào để lập hóa đơn.',
            })
        }
        return {
            order,
            lines,
            totals: {
                subtotal,
                discountTotal,
                taxTotal,
                grandTotal: subtotal.minus(discountTotal).plus(taxTotal),
            },
        }
    }

    private async buildDraft(
        db: Prisma.TransactionClient | PrismaService,
        source: InvoiceSourceDto,
    ) {
        if (!source.salesOrderId === !source.withdrawalRequestId) {
            throw new BadRequestException({
                code: 'INVOICE_SOURCE_INVALID',
                message: 'Phải chỉ rõ đúng một nguồn: đơn bán hoặc yêu cầu rút lô.',
            })
        }

        // Đơn lô chốt hóa đơn ngay khi xác nhận thì lúc lập chưa có lệnh xuất nào —
        // hóa đơn dựng thẳng từ dòng đơn, cho cả lô.
        if (source.salesOrderId) {
            const lotOrder = await db.salesOrder.findUnique({
                where: { id: source.salesOrderId },
                select: { kind: true, lotInvoiceMode: true },
            })
            if (
                lotOrder?.kind === SalesOrderKind.LOT &&
                lotOrder.lotInvoiceMode === SalesLotInvoiceMode.ON_CONFIRMATION
            ) {
                return this.buildWholeLotDraft(db, source.salesOrderId)
            }
            if (lotOrder?.kind === SalesOrderKind.DAY_TRADE) {
                return this.buildDayTradeDraft(db, source.salesOrderId)
            }
        }

        const deliveries = await db.salesDelivery.findMany({
            where: {
                status: SalesDeliveryStatus.POSTED,
                ...(source.withdrawalRequestId
                    ? { withdrawalRequestId: source.withdrawalRequestId }
                    : { salesOrderId: source.salesOrderId, withdrawalRequestId: null }),
            },
            include: {
                lines: {
                    include: {
                        orderLine: {
                            include: {
                                product: { select: { id: true, code: true, name: true, uom: true } },
                                vatRate: VAT_RATE_SELECT,
                            },
                        },
                        // Hàng khách đã trả lại (kho đã nhận) không còn là hàng bán.
                        returnLines: {
                            where: { salesReturn: { status: 'POSTED' } },
                            select: { actualQty: true },
                        },
                    },
                },
            },
            orderBy: { deliveryNo: 'asc' },
        })
        if (!deliveries.length) return this.buildReservedDraft(db, source)
        if (!deliveries.length) {
            throw new BadRequestException({
                code: 'INVOICE_NO_POSTED_DELIVERY',
                message: 'Chưa có lệnh xuất kho thành công để lập hóa đơn.',
            })
        }

        // Reconciliation must be settled first (spec v1.2 §4.1, §10.1).
        const reconciliation = await db.salesReconciliation.findFirst({
            where: source.withdrawalRequestId
                ? { withdrawalRequestId: source.withdrawalRequestId }
                : { salesOrderId: source.salesOrderId! },
            include: {
                lines: {
                    where: {
                        supersededById: null,
                        delivery: { status: { not: SalesDeliveryStatus.VOIDED } },
                    },
                    select: { status: true },
                },
            },
        })
        const settled =
            !!reconciliation &&
            reconciliation.lines.length > 0 &&
            reconciliation.lines.every(
                (line) =>
                    line.status === SalesReconciliationStatus.MATCHED ||
                    line.status === SalesReconciliationStatus.RESOLVED,
            )
        if (!settled) {
            throw new BadRequestException({
                code: 'INVOICE_RECONCILIATION_NOT_SETTLED',
                message: 'Đối soát chưa hoàn tất, chưa đủ điều kiện lập hóa đơn.',
            })
        }

        const orderId = source.salesOrderId ?? deliveries[0].salesOrderId
        const order = await db.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: {
                customer: {
                    select: {
                        id: true,
                        name: true,
                        taxCode: true,
                        billingAddress: true,
                        contactEmail: true,
                        accountingOwnerEmpId: true,
                    },
                },
                paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
            },
        })

        const fallbackVat = await this.defaultVat(db)
        const lines: InvoiceDraftLine[] = []
        let subtotal = new Prisma.Decimal(0)
        let discountTotal = new Prisma.Decimal(0)
        let taxTotal = new Prisma.Decimal(0)

        for (const delivery of deliveries) {
            for (const line of delivery.lines) {
                const returnedQty = line.returnLines.reduce(
                    (sum, row) => sum.plus(row.actualQty ?? 0),
                    new Prisma.Decimal(0),
                )
                const qty = new Prisma.Decimal(line.actualQty ?? 0).minus(returnedQty)
                if (!qty.greaterThan(0)) continue
                const orderLine = line.orderLine
                const unitPrice = /* CPVC không vào giá — CK chốt là cuối cùng. */ new Prisma.Decimal(orderLine.unitPrice)
                const gross = qty.mul(unitPrice)
                // discountAmount là chiết khấu TRÊN MỖI ĐƠN VỊ (Decimal(24,8) như đơn giá),
                // đúng như đơn đặt hàng của kinh doanh: thành tiền = SL × (giá − chiết khấu).
                const discount = new Prisma.Decimal(orderLine.discountAmount).mul(qty)
                const netAmount = gross.minus(discount)
                // taxRate is a fraction (0.1 = 10%), enforced by a 0..1 DB check on the line.
                const { taxRate, taxRateName } = vatOf(orderLine, fallbackVat)
                const taxAmount = taxRate ? netAmount.mul(taxRate) : new Prisma.Decimal(0)

                lines.push({
                    salesOrderLineId: orderLine.id,
                    salesDeliveryLineId: line.id,
                    productId: orderLine.productId,
                    description: orderLine.product.name,
                    uom: orderLine.product.uom,
                    qty,
                    unitPrice,
                    discountAmount: discount,
                    taxRate,
                    taxRateName,
                    netAmount,
                    taxAmount,
                    lineTotal: netAmount.plus(taxAmount),
                })
                subtotal = subtotal.plus(gross)
                discountTotal = discountTotal.plus(discount)
                taxTotal = taxTotal.plus(taxAmount)
            }
        }
        if (!lines.length) {
            throw new BadRequestException({
                code: 'INVOICE_NO_BILLABLE_LINE',
                message: 'Không có dòng thực xuất nào để lập hóa đơn.',
            })
        }

        const grandTotal = subtotal.minus(discountTotal).plus(taxTotal)
        return {
            order,
            lines,
            totals: { subtotal, discountTotal, taxTotal, grandTotal },
        }
    }

    /** Read-only preview for the accountant before anything is written. */
    /** Một môi trường trên màn cấu hình. Bí mật chỉ báo có/không, không bao giờ trả về. */
    private describeConfig(
        row: {
            environment: InvoiceEnvironment
            active: boolean
            baseUrl: string
            taxCode: string
            username: string
            password: string
            clientId: string
            clientSecret: string
            accessTokenExpiresAt: Date | null
            templateNo: string
            serial: string
            signType: number
            paymentMethod: string
            publishMinGapMs: number
            defaultVatRateId: string | null
            defaultVatRate?: { id: string; name: string } | null
            mock: boolean
        } | null,
        environment: InvoiceEnvironment,
    ) {
        if (!row) return { environment, configured: false as const }
        const mask = (value: string) =>
            value ? `${value.slice(0, 3)}${'*'.repeat(Math.max(value.length - 6, 0))}${value.slice(-3)}` : null
        const tokenValid = !!row.accessTokenExpiresAt && row.accessTokenExpiresAt.getTime() > Date.now()
        return {
            environment,
            configured: true as const,
            active: row.active,
            baseUrl: row.baseUrl,
            taxCode: row.taxCode || null,
            username: mask(row.username),
            hasPassword: Boolean(row.password),
            clientId: mask(row.clientId),
            hasClientId: Boolean(row.clientId),
            hasClientSecret: Boolean(row.clientSecret),
            /** Token MISA còn hạn tới lúc nào — null = chưa đăng nhập được lần nào / đã hết. */
            tokenExpiresAt: tokenValid ? row.accessTokenExpiresAt!.toISOString() : null,
            templateNo: row.templateNo || null,
            serial: row.serial || null,
            signType: row.signType,
            paymentMethod: row.paymentMethod,
            publishMinGapMs: row.publishMinGapMs,
            defaultVatRateId: row.defaultVatRateId,
            defaultVatRateName: row.defaultVatRate?.name ?? null,
            mock: row.mock,
        }
    }

    /**
     * Cả hai môi trường cùng lúc, kèm cấu hình đang thực sự được dùng. Bí mật (mật khẩu,
     * appId) không bao giờ rời khỏi máy chủ — chỉ trả về cờ báo đã có hay chưa.
     */
    async misaSettings() {
        const rows = await this.prisma.invoiceProviderConfig.findMany({
            include: { defaultVatRate: { select: { id: true, name: true } } },
        })
        const running = await this.misa.config()
        return {
            provider: 'MISA meInvoice',
            /** ENV = chưa lưu môi trường nào, đang chạy theo biến môi trường máy chủ. */
            source: running.source,
            activeEnvironment: running.source === 'DATABASE' ? running.environment : null,
            /** Cấu hình thực tế đang dùng để phát hành — có thể vẫn đến từ biến môi trường. */
            running: {
                environment: running.environment,
                baseUrl: running.baseUrl,
                serial: running.serial,
                templateNo: running.templateNo,
                mock: running.mock,
            },
            environments: [
                this.describeConfig(
                    rows.find((row) => row.environment === InvoiceEnvironment.TEST) ?? null,
                    InvoiceEnvironment.TEST,
                ),
                this.describeConfig(
                    rows.find((row) => row.environment === InvoiceEnvironment.PRODUCTION) ?? null,
                    InvoiceEnvironment.PRODUCTION,
                ),
            ],
        }
    }

    async providerFingerprint() { return this.misa.providerFingerprint() }

    /**
     * Lưu cấu hình của MỘT môi trường. Lưu không đồng nghĩa với dùng: muốn đổi nơi hóa đơn
     * bay tới phải bấm chuyển riêng, để không ai vừa sửa vài chữ đã vô tình bắn sang MISA thật.
     *
     * User, mật khẩu, ClientID và ClientSecret để trống = GIỮ NGUYÊN giá trị cũ — màn cấu hình
     * chỉ nhận được giá trị đã che nên không thể gửi lại, để trống mà ghi đè thì mất kết nối.
     * Mật khẩu và ClientSecret được mã hóa trước khi lưu. Lưu là bỏ token cũ: thông tin đăng
     * nhập có thể vừa đổi, lần gọi sau sẽ đăng nhập lại.
     */
    async updateMisaSettings(dto: UpdateInvoiceProviderConfigDto, actor: ScopedActor) {
        const environment = dto.environment
        const current = await this.prisma.invoiceProviderConfig.findUnique({
            where: { environment },
        })
        const username = dto.username?.trim() || current?.username
        const password = dto.password?.trim() ? sealSecret(dto.password.trim()) : current?.password
        const clientId = dto.clientId?.trim() || current?.clientId
        const clientSecret = dto.clientSecret?.trim() ? sealSecret(dto.clientSecret.trim()) : current?.clientSecret
        if (!username || !password || !clientId || !clientSecret) {
            throw new BadRequestException({
                code: 'MISA_CREDENTIALS_REQUIRED',
                message: 'Môi trường này phải có đủ tài khoản, mật khẩu, ClientID và ClientSecret.',
            })
        }
        const signType = dto.signType ?? 2
        if (!(MISA_SIGN_TYPES as readonly number[]).includes(signType)) {
            throw new BadRequestException({
                code: 'MISA_SIGN_TYPE_UNSUPPORTED',
                message: 'Cổng MISA mới chỉ nhận hình thức ký 2 (MISA ký bằng HSM) hoặc 5 (máy tính tiền).',
            })
        }

        const data = {
            provider: 'MISA',
            baseUrl: dto.baseUrl.trim().replace(/\/+$/, ''),
            taxCode: dto.taxCode.trim(),
            username,
            password,
            clientId,
            clientSecret,
            accessToken: null,
            accessTokenExpiresAt: null,
            templateNo: dto.templateNo.trim(),
            serial: dto.serial.trim(),
            signType,
            paymentMethod: dto.paymentMethod?.trim() || 'TM/CK',
            publishMinGapMs: dto.publishMinGapMs ?? 3000,
            defaultVatRateId: dto.defaultVatRateId ?? null,
            mock: dto.mock ?? false,
            updatedById: actor.userId,
        }

        // Dòng đầu tiên của cả hệ thống thì bật dùng luôn — nếu không sẽ không có cấu hình
        // nào active, và mọi thứ vẫn chạy theo biến môi trường dù người dùng tưởng đã xong.
        const anyActive = await this.prisma.invoiceProviderConfig.count({ where: { active: true } })

        await this.prisma.invoiceProviderConfig.upsert({
            where: { environment },
            create: { environment, active: anyActive === 0, ...data },
            update: { ...data, version: { increment: 1 } },
        })

        this.misa.invalidateConfigCache()
        return this.misaSettings()
    }

    /** Chuyển môi trường đang dùng. Đúng một dòng active, đổi trong một transaction. */
    async activateMisaEnvironment(environment: InvoiceEnvironment) {
        const target = await this.prisma.invoiceProviderConfig.findUnique({
            where: { environment },
        })
        if (!target) {
            throw new BadRequestException({
                code: 'MISA_CONFIG_NOT_FOUND',
                message: 'Môi trường này chưa được cấu hình. Nhập và lưu trước khi chuyển sang dùng.',
            })
        }

        await this.prisma.$transaction([
            this.prisma.invoiceProviderConfig.updateMany({
                where: { environment: { not: environment } },
                data: { active: false },
            }),
            this.prisma.invoiceProviderConfig.update({
                where: { environment },
                data: { active: true },
            }),
        ])

        this.misa.invalidateConfigCache()
        return this.misaSettings()
    }

    /** Kiểm tra kết nối một môi trường: đăng nhập + lấy ký hiệu năm nay. Không phát hành gì. */
    async testMisaConnection(environment: InvoiceEnvironment) {
        const result = await this.misa.testConnection(environment, new Date().getFullYear())
        this.misa.invalidateConfigCache()
        return result
    }

    /** Bước 2 khi tài khoản MISA bật xác thực 2 bước. */
    async verifyMisaOtp(environment: InvoiceEnvironment, userId: string, code: string) {
        const result = await this.misa.verifyOtp(environment, userId, code, new Date().getFullYear())
        this.misa.invalidateConfigCache()
        return result
    }

    /** Ký hiệu đã đăng ký trên meInvoice của một năm — để chọn thay vì gõ tay. */
    async misaTemplates(environment: InvoiceEnvironment, year: number) {
        const cfg = await this.misa.configFor(environment)
        return { year, templates: await this.misa.templates(cfg, year) }
    }

    /**
     * Mã giao dịch MISA (TransactionID) của hóa đơn đã phát hành — khóa của xem / tải file.
     * Hóa đơn cũ chưa lưu mã thì hỏi MISA theo RefID một lần rồi lưu lại.
     */
    private async issuedTransactionId(invoiceId: string) {
        const invoice = await this.prisma.salesInvoice.findUnique({
            where: { id: invoiceId },
            select: { invoiceNoInternal: true, status: true, misaInvoiceNo: true, misaTransactionId: true },
        })
        if (!invoice) throw new NotFoundException('SALES_INVOICE_NOT_FOUND')
        // Chỉ hóa đơn đã ra ở MISA (đã phát hành, hoặc đã bị thay thế — tờ gốc vẫn tồn tại):
        // MISA trả link kể cả với chứng từ chưa ra hóa đơn.
        if (invoice.status !== SalesInvoiceStatus.ISSUED && invoice.status !== SalesInvoiceStatus.REPLACED) {
            throw new BadRequestException({
                code: 'SALES_INVOICE_NOT_ISSUED',
                message: 'Chỉ xem được bản hóa đơn của chứng từ đã phát hành.',
            })
        }
        let transactionId = invoice.misaTransactionId
        if (!transactionId) {
            const status = await this.misa.getStatus(invoice.invoiceNoInternal)
            transactionId = status.published ? status.misaTransactionId ?? null : null
            if (transactionId) {
                await this.prisma.salesInvoice.update({ where: { id: invoiceId }, data: { misaTransactionId: transactionId } })
            }
        }
        if (!transactionId) {
            throw new BadRequestException({
                code: 'MISA_VIEW_UNAVAILABLE',
                message: 'Chưa có mã tra cứu MISA của hóa đơn này. Kiểm tra hóa đơn trên meInvoice hoặc thử lại sau.',
            })
        }
        return { transactionId, invoiceNo: invoice.misaInvoiceNo }
    }

    /** Link xem bản hóa đơn trên meInvoice (có hạn — lấy lại mỗi lần bấm). */
    async documentUrl(invoiceId: string) {
        const { transactionId, invoiceNo } = await this.issuedTransactionId(invoiceId)
        const url = await this.misa.viewUrl(transactionId)
        if (!url) {
            throw new BadRequestException({
                code: 'MISA_VIEW_UNAVAILABLE',
                message: 'MISA chưa có bản in cho hóa đơn này. Kiểm tra trạng thái phát hành hoặc thử lại sau.',
            })
        }
        return { url, invoiceNo }
    }

    /** File gốc của hóa đơn đã phát hành: PDF có chữ ký số hoặc XML (để lưu / gửi kế toán). */
    async documentFile(invoiceId: string, type: 'pdf' | 'xml') {
        const { transactionId, invoiceNo } = await this.issuedTransactionId(invoiceId)
        const file = await this.misa.download(transactionId, type === 'xml' ? 'Xml' : 'Pdf')
        if (!file) {
            throw new BadRequestException({
                code: 'MISA_DOWNLOAD_UNAVAILABLE',
                message: 'MISA chưa trả file cho hóa đơn này. Thử lại sau ít phút.',
            })
        }
        const fileName = invoiceNo ? `HD_${invoiceNo}.${type}` : file.fileName
        return { ...file, fileName }
    }


    async misaPreview(source: InvoiceSourceDto) {
        // Rebuild and revalidate edits/fingerprint without creating a draft or notifications.
        const preview = await this.preview(source)
        return this.misa.previewUrl({
            transactionId: randomUUID(),
            invoiceDate: new Date().toISOString().slice(0, 10),
            buyerName: preview.buyer.name,
            buyerTaxCode: preview.buyer.taxCode,
            buyerAddress: preview.buyer.address,
            buyerEmail: preview.buyer.email,
            currency: preview.currency,
            ...preview.totals,
            lines: preview.lines,
        })
    }

    async draftMisaPreview(id: string) {
        const invoice = await this.prisma.salesInvoice.findUnique({ where: { id }, include: {
            ...detailInclude,
            originalInvoice: { select: { invoiceNoInternal: true, misaInvoiceNo: true, misaTemplateNo: true, misaSerial: true, invoiceDate: true } },
        } })
        if (!invoice) throw new NotFoundException('SALES_INVOICE_NOT_FOUND')
        if (invoice.status !== SalesInvoiceStatus.DRAFT && invoice.status !== SalesInvoiceStatus.ISSUE_FAILED) {
            throw new BadRequestException('Chỉ xem trước hóa đơn nháp hoặc phát hành lỗi. Hóa đơn đã phát hành dùng chức năng xem hóa đơn.')
        }
        return this.misa.previewUrl({ ...this.misaRequestFor(invoice), adjustment: this.correctionReference(invoice) })
    }

    /** Phần "hóa đơn liên quan" gửi MISA cho hóa đơn điều chỉnh / thay thế; hóa đơn gốc thì không có. */
    private correctionReference(invoice: {
        documentType: SalesInvoiceDocumentType
        adjustmentDirection: SalesInvoiceAdjustmentDirection | null
        note: string | null
        correctionReason?: string | null
        adjustReplaceReasonCode?: number | null
        originalInvoice: {
            invoiceNoInternal: string
            misaInvoiceNo: string | null
            misaTemplateNo: string | null
            misaSerial: string | null
            invoiceDate: Date
        } | null
    }): MisaAdjustmentReference | undefined {
        if (invoice.documentType === SalesInvoiceDocumentType.ORIGINAL) return undefined
        const original = invoice.originalInvoice
        if (!original) throw new BadRequestException('Không tìm thấy hóa đơn gốc.')
        return {
            kind: invoice.documentType === SalesInvoiceDocumentType.REPLACEMENT ? 'REPLACEMENT' : 'ADJUSTMENT',
            direction: invoice.adjustmentDirection ?? undefined,
            originalInvoiceNo: original.misaInvoiceNo ?? original.invoiceNoInternal,
            originalTemplateNo: original.misaTemplateNo ?? '',
            originalSerial: original.misaSerial ?? '',
            // Đúng ngày đã gửi làm InvDate khi phát hành hóa đơn gốc (misaRequestFor).
            originalInvoiceDate: original.invoiceDate.toISOString().slice(0, 10),
            note: invoice.note ?? invoice.correctionReason ?? '',
            reasonCode: invoice.adjustReplaceReasonCode ?? DEFAULT_ADJUST_REPLACE_REASON,
        }
    }

    /**
     * Đổi mã lý do CQT của hóa đơn điều chỉnh / thay thế chưa phát hành (nháp hoặc phát hành
     * lỗi) — như chọn lại ô "Lý do thay thế theo quy định của CQT" trên meInvoice.
     */
    async updateAdjustReplaceReason(id: string, code: number, actor: ScopedActor) {
        const invoice = await this.prisma.salesInvoice.findUnique({ where: { id } })
        if (!invoice) throw new NotFoundException('SALES_INVOICE_NOT_FOUND')
        if (invoice.documentType === SalesInvoiceDocumentType.ORIGINAL) {
            throw new BadRequestException('Hóa đơn gốc không có lý do điều chỉnh / thay thế.')
        }
        if (invoice.status !== SalesInvoiceStatus.DRAFT && invoice.status !== SalesInvoiceStatus.ISSUE_FAILED) {
            throw new BadRequestException('Chỉ đổi lý do khi hóa đơn còn nháp hoặc phát hành lỗi.')
        }
        if (!isValidAdjustReplaceReason(code, invoice.documentType)) {
            throw new BadRequestException({ code: 'SALES_CORRECTION_REASON_CODE_INVALID', message: 'Mã lý do không hợp với loại hóa đơn.' })
        }
        await this.prisma.$transaction(async (tx) => {
            await tx.salesInvoice.update({ where: { id }, data: { adjustReplaceReasonCode: code, version: { increment: 1 } } })
            await this.events.record(tx, {
                entityType: 'SALES_INVOICE',
                entityId: id,
                eventType: 'REASON_CODE_CHANGED',
                actorId: actor.userId,
                metadata: { from: invoice.adjustReplaceReasonCode, to: code },
            })
        })
        return this.detail(id)
    }

    async preview(source: InvoiceSourceDto) {
        const original = await this.buildDraft(this.prisma, source)
        const sourceFingerprint = invoiceSourceFingerprint(original)
        const draft = { ...original, ...applyInvoiceAccountingEdits(original, source, sourceFingerprint) }
        return {
            sourceFingerprint,
            changed: draft.changed,
            buyer: {
                name: draft.order.customer.name,
                taxCode: draft.order.customer.taxCode,
                address: draft.order.customer.billingAddress,
                email: draft.order.customer.contactEmail,
            },
            currency: draft.order.currency,
            lines: draft.lines.map((line, index) => ({
                lineNo: index + 1,
                ...line,
                qty: line.qty.toString(),
                unitPrice: line.unitPrice.toString(),
                discountAmount: line.discountAmount.toString(),
                taxRate: line.taxRate?.toString() ?? null,
                taxRateName: line.taxRateName,
                netAmount: line.netAmount.toString(),
                taxAmount: line.taxAmount.toString(),
                lineTotal: line.lineTotal.toString(),
            })),
            totals: {
                subtotal: draft.totals.subtotal.toString(),
                discountTotal: draft.totals.discountTotal.toString(),
                taxTotal: draft.totals.taxTotal.toString(),
                grandTotal: draft.totals.grandTotal.toString(),
            },
            warnings: 'warnings' in draft ? draft.warnings : [],
        }
    }

    /**
     * Creates the DRAFT invoice, including its internal number, BEFORE any external call.
     * That number doubles as the MISA transaction key so a retry is always recoverable.
     */
    async createDraft(source: InvoiceSourceDto, actor: ScopedActor) {
        const invoiceId = await this.prisma.$transaction(async (tx) => {
            const sourceId = source.withdrawalRequestId ?? source.salesOrderId
            if (!sourceId || (!!source.withdrawalRequestId === !!source.salesOrderId)) throw new BadRequestException('Chọn đúng một chứng từ nguồn.')
            await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`invoice-source:${sourceId}`}))`
            const existing = await tx.salesInvoice.findFirst({
                where: {
                    documentType: SalesInvoiceDocumentType.ORIGINAL,
                    status: { not: SalesInvoiceStatus.CANCELLED },
                    ...(source.withdrawalRequestId
                        ? { withdrawalRequestId: source.withdrawalRequestId }
                        : { salesOrderId: source.salesOrderId! }),
                },
                select: { id: true },
            })
            if (existing) {
                if (!source.requestId && !source.lineEdits && !source.expectedFingerprint) return existing.id
                const creation = await tx.salesWorkflowEvent.findFirst({
                    where: { entityType: 'SALES_INVOICE', entityId: existing.id, eventType: 'CREATE' },
                })
                if (source.requestId && (creation?.metadata as any)?.requestId === source.requestId) return existing.id
                throw new ConflictException({ code: 'INVOICE_ALREADY_EXISTS', message: 'Chứng từ đã có hóa đơn. Tải lại danh sách để mở đúng bản đang lưu.' })
            }

            const original = await this.buildDraft(tx, source)
            const fingerprint = invoiceSourceFingerprint(original)
            const draft = { ...original, ...applyInvoiceAccountingEdits(original, source, fingerprint, true) }

            const invoiceDate = new Date()
            const paymentTermDays =
                draft.order.paymentTermType === PaymentTermType.NET_DAYS
                    ? draft.order.paymentTermDays
                    : 0
            const dueDate = draft.order.paymentPlans.at(-1)?.dueDate
                ? new Date(draft.order.paymentPlans.at(-1)!.dueDate)
                : new Date(invoiceDate)
            if (!draft.order.paymentPlans.length) {
                dueDate.setDate(dueDate.getDate() + (paymentTermDays ?? 0))
            }

            const invoice = await tx.salesInvoice.create({
                data: {
                    invoiceNoInternal: await this.nextInvoiceNo(tx, invoiceDate),
                    salesOrderId: source.withdrawalRequestId ? null : source.salesOrderId!,
                    withdrawalRequestId: source.withdrawalRequestId ?? null,
                    documentType: SalesInvoiceDocumentType.ORIGINAL,
                    status: SalesInvoiceStatus.DRAFT,
                    legalEntityId: draft.order.legalEntityId,
                    customerPartyId: draft.order.customerPartyId,
                    accountantEmployeeId: draft.order.customer.accountingOwnerEmpId,
                    // Buyer details frozen here: later master-data edits must not rewrite the document.
                    buyerName: draft.order.customer.name,
                    buyerTaxCode: draft.order.customer.taxCode,
                    buyerAddress: draft.order.customer.billingAddress,
                    buyerEmail: draft.order.customer.contactEmail,
                    currency: draft.order.currency,
                    subtotal: draft.totals.subtotal,
                    discountTotal: draft.totals.discountTotal,
                    taxTotal: draft.totals.taxTotal,
                    grandTotal: draft.totals.grandTotal,
                    invoiceDate,
                    paymentTermDays,
                    dueDate,
                    createdById: actor.userId,
                    lines: {
                        create: draft.lines.map((line, index) => ({
                            lineNo: index + 1,
                            salesOrderLineId: line.salesOrderLineId,
                            salesDeliveryLineId: line.salesDeliveryLineId,
                            productId: line.productId,
                            description: line.description,
                            uom: line.uom,
                            qty: line.qty,
                            unitPrice: line.unitPrice,
                            discountAmount: line.discountAmount,
                            taxRate: line.taxRate,
                            taxRateName: line.taxRateName,
                            netAmount: line.netAmount,
                            taxAmount: line.taxAmount,
                            lineTotal: line.lineTotal,
                        })),
                    },
                },
                select: { id: true, invoiceNoInternal: true },
            })
            await this.events.record(tx, {
                entityType: 'SALES_INVOICE',
                entityId: invoice.id,
                eventType: 'CREATE',
                toStatus: SalesInvoiceStatus.DRAFT,
                actorId: actor.userId,
                metadata: { requestId: source.requestId ?? null },
            })
            if (draft.changed) {
                const change = await tx.salesWorkflowEvent.create({ data: {
                    entityType: 'SALES_INVOICE', entityId: invoice.id, eventType: 'ACCOUNTING_EDITED',
                    actorId: actor.userId, reason: source.changeReason!.trim(),
                    metadata: { before: accountingSnapshot(original.lines), after: accountingSnapshot(draft.lines), sourceFingerprint: fingerprint },
                } })
                const audience = await this.accountingChangeAudience(tx, invoice.id)
                await this.notificationOutbox.emit({
                    eventType: 'sales.invoice.accounting_changed', aggregateType: 'SALES_INVOICE', aggregateId: invoice.id,
                    dedupeKey: `invoice-accounting-change:${change.id}`,
                    payload: { entityType: 'SALES_INVOICE', entityId: invoice.id, changeId: change.id,
                        invoiceNo: invoice.invoiceNoInternal, reasonSummary: source.changeReason!.trim(),
                        recipientUserIds: audience.userIds, recipientPermissionCodes: [PERMISSIONS.sales.approveOrder],
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                }, tx)
            }
            return invoice.id
        })
        return this.detail(invoiceId)
    }

    /**
     * Hóa đơn điều chỉnh nháp cho một phiếu điều chỉnh đơn bán (DCBH) đã duyệt.
     *
     * Số trên hóa đơn = (hóa đơn lẽ ra phải có theo đơn hiện tại) − (đã xuất hóa đơn: gốc +
     * các hóa đơn điều chỉnh đã phát hành). Mỗi dòng đơn tách tối đa hai phần:
     *   - chỉnh đơn giá trên lượng đã xuất hóa đơn:  q0 × (p1 − p0)
     *   - chỉnh lượng theo giá mới:                  (q1 − q0) × p1
     * Phần tăng và phần giảm đi hai hóa đơn riêng, vì số tiền trên hóa đơn luôn dương.
     *
     * Không còn chênh lệch (ví dụ đã được hóa đơn điều chỉnh của phiếu khác bao luôn) thì
     * đánh dấu phiếu đã xong phần hóa đơn và trả về danh sách rỗng.
     */
    async createAdjustmentDrafts(salesOrderAdjustmentId: string, actor: ScopedActor) {
        const result = await this.prisma.$transaction(async (tx) => {
            const adjustment = await tx.salesOrderAdjustment.findUnique({
                where: { id: salesOrderAdjustmentId },
                include: { salesOrder: { select: { id: true, orderNo: true } } },
            })
            if (!adjustment) throw new NotFoundException('SALES_ORDER_ADJUSTMENT_NOT_FOUND')
            await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${adjustment.salesOrderId}::uuid FOR UPDATE`
            if (adjustment.status !== 'APPROVED' || !adjustment.requiresInvoiceCorrection) {
                throw new BadRequestException({
                    code: 'SALES_ADJUSTMENT_NO_INVOICE_CORRECTION',
                    message: 'Chỉ lập hóa đơn điều chỉnh cho phiếu đã duyệt có yêu cầu "Điều chỉnh HĐ".',
                })
            }
            // Hóa đơn đi theo hàng thật: phần xuất bổ sung / nhập trả chưa xong thì chưa biết
            // số thực tế để điều chỉnh.
            if (adjustment.requiresWarehouseCorrection && !adjustment.warehouseCorrectedAt) {
                throw new BadRequestException({
                    code: 'SALES_ADJUSTMENT_WAREHOUSE_PENDING',
                    message: 'Kho chưa xong phần xuất bổ sung / nhập trả của phiếu — hóa đơn điều chỉnh lập sau khi kho xác nhận, theo số thực tế.',
                })
            }
            const live = await tx.salesInvoice.findMany({
                where: { salesOrderAdjustmentId, status: { not: SalesInvoiceStatus.CANCELLED } },
                select: { id: true },
            })
            if (live.length) return { invoiceIds: live.map((row) => row.id), corrected: false }
            if (adjustment.invoiceCorrectedAt) return { invoiceIds: [], corrected: true }

            // Hóa đơn đang hiệu lực của đơn: hóa đơn gốc, hoặc hóa đơn thay thế mới nhất của nó.
            const originals = await tx.salesInvoice.findMany({
                where: {
                    documentType: { in: [SalesInvoiceDocumentType.ORIGINAL, SalesInvoiceDocumentType.REPLACEMENT] },
                    status: SalesInvoiceStatus.ISSUED,
                    OR: [
                        { salesOrderId: adjustment.salesOrderId },
                        { withdrawalRequest: { salesOrderId: adjustment.salesOrderId } },
                    ],
                },
                include: {
                    lines: true,
                    corrections: {
                        where: { status: { not: SalesInvoiceStatus.CANCELLED } },
                        include: { lines: true },
                    },
                },
            })
            if (originals.length !== 1) {
                throw new BadRequestException({
                    code: 'SALES_ADJUSTMENT_INVOICE_ORIGINAL_AMBIGUOUS',
                    message: originals.length
                        ? `Đơn ${adjustment.salesOrder.orderNo} có ${originals.length} hóa đơn gốc (theo từng lần rút) — chưa hỗ trợ tự lập hóa đơn điều chỉnh, lập trực tiếp trên meInvoice.`
                        : `Đơn ${adjustment.salesOrder.orderNo} chưa có hóa đơn gốc đã phát hành để điều chỉnh.`,
                })
            }
            const original = originals[0]
            const pendingCorrection = original.corrections.find(
                (row) => row.status !== SalesInvoiceStatus.ISSUED,
            )
            if (pendingCorrection) {
                throw new ConflictException({
                    code: 'SALES_INVOICE_CORRECTION_PENDING',
                    message: `Hóa đơn gốc đang có hóa đơn điều chỉnh / thay thế ${pendingCorrection.invoiceNoInternal} chưa phát hành — phát hành hoặc hủy nó trước.`,
                })
            }

            // Loại hóa đơn: theo yêu cầu lập từ màn hóa đơn; chuỗi đã thay thế thì luôn thay
            // thế tiếp, đã điều chỉnh thì luôn điều chỉnh tiếp (NĐ 70/2025).
            const request = parseCorrectionRequest(adjustment.invoiceCorrection)
            const mode =
                original.documentType === SalesInvoiceDocumentType.REPLACEMENT
                    ? 'REPLACEMENT'
                    : (request?.mode ?? 'ADJUSTMENT')
            if (mode === 'REPLACEMENT') {
                if (original.corrections.some((row) => row.documentType === SalesInvoiceDocumentType.ADJUSTMENT)) {
                    throw new BadRequestException({
                        code: 'SALES_INVOICE_ALREADY_ADJUSTED',
                        message: 'Hóa đơn đã được xử lý bằng hóa đơn điều chỉnh — lần sau tiếp tục lập điều chỉnh, không thay thế.',
                    })
                }
                const target = await this.buildDraft(tx, {
                    salesOrderId: original.withdrawalRequestId ? undefined : original.salesOrderId!,
                    withdrawalRequestId: original.withdrawalRequestId ?? undefined,
                })
                const replacement = await this.insertReplacement(tx, {
                    source: original,
                    lines: target.lines,
                    totals: target.totals,
                    reason: request?.reason ?? adjustment.reason,
                    reasonCode: request?.reasonCode ?? null,
                    agreementNo: request?.agreementNo ?? null,
                    agreementDate: request?.agreementDate ?? null,
                    buyer: request?.buyer,
                    salesOrderAdjustmentId,
                    actor,
                })
                return { invoiceIds: [replacement.id], corrected: false }
            }

            // Đã xuất hóa đơn tới đâu, theo từng dòng đơn.
            type Invoiced = { qty: Prisma.Decimal; net: Prisma.Decimal; tax: Prisma.Decimal; sample: (typeof original.lines)[number] }
            const invoiced = new Map<string, Invoiced>()
            const addInvoiced = (line: (typeof original.lines)[number], sign: number, countsQty: boolean) => {
                const current = invoiced.get(line.salesOrderLineId) ?? {
                    qty: new Prisma.Decimal(0),
                    net: new Prisma.Decimal(0),
                    tax: new Prisma.Decimal(0),
                    sample: line,
                }
                if (countsQty) current.qty = current.qty.plus(new Prisma.Decimal(line.qty).mul(sign))
                current.net = current.net.plus(new Prisma.Decimal(line.netAmount).mul(sign))
                current.tax = current.tax.plus(new Prisma.Decimal(line.taxAmount).mul(sign))
                invoiced.set(line.salesOrderLineId, current)
            }
            for (const line of original.lines) addInvoiced(line, 1, true)
            for (const correction of original.corrections) {
                if (correction.documentType !== SalesInvoiceDocumentType.ADJUSTMENT) {
                    throw new BadRequestException({
                        code: 'SALES_INVOICE_REPLACEMENT_UNSUPPORTED',
                        message: 'Hóa đơn gốc đã có hóa đơn thay thế — chưa hỗ trợ điều chỉnh tiếp.',
                    })
                }
                const sign = correction.adjustmentDirection === 'DECREASE' ? -1 : 1
                for (const line of correction.lines) addInvoiced(line, sign, line.adjustsQty)
            }

            // Hóa đơn lẽ ra phải có nếu lập lại hôm nay từ đơn đã điều chỉnh.
            const target = await this.buildDraft(tx, {
                salesOrderId: original.withdrawalRequestId ? undefined : original.salesOrderId!,
                withdrawalRequestId: original.withdrawalRequestId ?? undefined,
            })
            const targetByLine = new Map<string, { qty: Prisma.Decimal; net: Prisma.Decimal; tax: Prisma.Decimal; line: InvoiceDraftLine }>()
            for (const line of target.lines) {
                const current = targetByLine.get(line.salesOrderLineId) ?? {
                    qty: new Prisma.Decimal(0),
                    net: new Prisma.Decimal(0),
                    tax: new Prisma.Decimal(0),
                    line,
                }
                current.qty = current.qty.plus(line.qty)
                current.net = current.net.plus(line.netAmount)
                current.tax = current.tax.plus(line.taxAmount)
                targetByLine.set(line.salesOrderLineId, current)
            }

            type Part = {
                salesOrderLineId: string
                productId: string
                description: string
                uom: string
                qty: Prisma.Decimal
                unitPrice: Prisma.Decimal
                taxRate: Prisma.Decimal | null
                taxRateName: string | null
                /** Có dấu: dương = tăng, âm = giảm. */
                net: Prisma.Decimal
                adjustsQty: boolean
            }
            const parts: Part[] = []
            const lineIds = new Set([...invoiced.keys(), ...targetByLine.keys()])
            for (const lineId of lineIds) {
                const done = invoiced.get(lineId)
                const want = targetByLine.get(lineId)
                const q0 = done?.qty ?? new Prisma.Decimal(0)
                const n0 = done?.net ?? new Prisma.Decimal(0)
                const q1 = want?.qty ?? new Prisma.Decimal(0)
                const n1 = want?.net ?? new Prisma.Decimal(0)
                const base = want?.line ?? done!.sample
                const p1 = q1.greaterThan(0) ? n1.div(q1) : q0.greaterThan(0) ? n0.div(q0) : new Prisma.Decimal(0)
                const p0 = q0.greaterThan(0) ? n0.div(q0) : p1
                const taxRate = base.taxRate == null ? null : new Prisma.Decimal(base.taxRate)
                const common = {
                    salesOrderLineId: lineId,
                    productId: base.productId,
                    uom: base.uom,
                    taxRate,
                    taxRateName: base.taxRateName,
                }
                const priceNet = q0.mul(p1).minus(n0).toDecimalPlaces(4)
                if (q0.greaterThan(0) && !priceNet.isZero()) {
                    parts.push({
                        ...common,
                        description: `${base.description} (điều chỉnh đơn giá)`,
                        qty: q0,
                        unitPrice: p1.minus(p0).abs().toDecimalPlaces(8),
                        net: priceNet,
                        adjustsQty: false,
                    })
                }
                const qtyDelta = q1.minus(q0)
                const qtyNet = n1.minus(n0).minus(priceNet).toDecimalPlaces(4)
                if (!qtyDelta.isZero() && !qtyNet.isZero()) {
                    parts.push({
                        ...common,
                        description: `${base.description} (điều chỉnh số lượng)`,
                        qty: qtyDelta.abs(),
                        unitPrice: p1.toDecimalPlaces(8),
                        net: qtyNet,
                        adjustsQty: true,
                    })
                }
                // Thuế suất đổi thì phần chênh thuế không còn bằng tiền chênh × thuế suất —
                // việc đó là của hóa đơn thay thế, không phải điều chỉnh.
                const t0 = done?.tax ?? new Prisma.Decimal(0)
                const t1 = want?.tax ?? new Prisma.Decimal(0)
                const expectedTaxDelta = n1.minus(n0).mul(taxRate ?? 0)
                if (t1.minus(t0).minus(expectedTaxDelta).abs().greaterThan(1)) {
                    throw new BadRequestException({
                        code: 'SALES_ADJUSTMENT_TAX_RATE_CHANGED',
                        message: `Dòng "${base.description}" đổi thuế suất so với hóa đơn gốc — cần hóa đơn thay thế, không lập điều chỉnh được.`,
                    })
                }
            }

            if (!parts.length) {
                // Chênh lệch đã được hóa đơn khác bao hết: phần hóa đơn của phiếu coi như xong.
                await tx.salesOrderAdjustment.update({
                    where: { id: salesOrderAdjustmentId },
                    data: {
                        invoiceCorrectedAt: new Date(),
                        ...(!adjustment.requiresWarehouseCorrection || adjustment.warehouseCorrectedAt
                            ? { appliedAt: new Date() }
                            : {}),
                    },
                })
                return { invoiceIds: [], corrected: true }
            }

            const invoiceIds: string[] = []
            const invoiceDate = new Date()
            for (const direction of ['INCREASE', 'DECREASE'] as const) {
                const own = parts.filter((part) =>
                    direction === 'INCREASE' ? part.net.greaterThan(0) : part.net.lessThan(0),
                )
                if (!own.length) continue
                const lines = own.map((part, index) => {
                    const netAmount = part.net.abs()
                    const taxAmount = part.taxRate ? netAmount.mul(part.taxRate).toDecimalPlaces(4) : new Prisma.Decimal(0)
                    return {
                        lineNo: index + 1,
                        salesOrderLineId: part.salesOrderLineId,
                        salesDeliveryLineId: null,
                        productId: part.productId,
                        description: part.description,
                        uom: part.uom,
                        qty: part.qty,
                        unitPrice: part.unitPrice,
                        discountAmount: new Prisma.Decimal(0),
                        taxRate: part.taxRate,
                        taxRateName: part.taxRateName,
                        netAmount,
                        taxAmount,
                        lineTotal: netAmount.plus(taxAmount),
                        adjustsQty: part.adjustsQty,
                    }
                })
                const subtotal = lines.reduce((sum, line) => sum.plus(line.netAmount), new Prisma.Decimal(0))
                const taxTotal = lines.reduce((sum, line) => sum.plus(line.taxAmount), new Prisma.Decimal(0))
                const originalNo = original.misaInvoiceNo ?? original.invoiceNoInternal
                const invoice = await tx.salesInvoice.create({
                    data: {
                        invoiceNoInternal: await this.nextInvoiceNo(tx, invoiceDate),
                        salesOrderId: original.salesOrderId,
                        withdrawalRequestId: original.withdrawalRequestId,
                        documentType: SalesInvoiceDocumentType.ADJUSTMENT,
                        originalInvoiceId: original.id,
                        salesOrderAdjustmentId,
                        adjustmentDirection: direction,
                        status: SalesInvoiceStatus.DRAFT,
                        legalEntityId: original.legalEntityId,
                        customerPartyId: original.customerPartyId,
                        accountantEmployeeId: original.accountantEmployeeId,
                        buyerName: original.buyerName,
                        buyerTaxCode: original.buyerTaxCode,
                        buyerAddress: original.buyerAddress,
                        buyerEmail: original.buyerEmail,
                        currency: original.currency,
                        subtotal,
                        discountTotal: 0,
                        taxTotal,
                        grandTotal: subtotal.plus(taxTotal),
                        invoiceDate,
                        paymentTermDays: original.paymentTermDays,
                        dueDate: original.dueDate,
                        note: `Điều chỉnh ${direction === 'INCREASE' ? 'tăng' : 'giảm'} cho hóa đơn số ${originalNo} theo phiếu ${adjustment.adjustmentNo}. Lý do: ${request?.reason ?? adjustment.reason}`,
                        correctionReason: request?.reason ?? adjustment.reason,
                        adjustReplaceReasonCode: request?.reasonCode ?? DEFAULT_ADJUST_REPLACE_REASON,
                        agreementNo: request?.agreementNo ?? null,
                        agreementDate: request?.agreementDate ? new Date(request.agreementDate) : null,
                        createdById: actor.userId,
                        lines: { create: lines },
                    },
                    select: { id: true },
                })
                await this.events.record(tx, {
                    entityType: 'SALES_INVOICE',
                    entityId: invoice.id,
                    eventType: 'CREATE_ADJUSTMENT',
                    toStatus: SalesInvoiceStatus.DRAFT,
                    actorId: actor.userId,
                    metadata: {
                        originalInvoiceId: original.id,
                        salesOrderAdjustmentId,
                        direction,
                    },
                })
                invoiceIds.push(invoice.id)
            }
            return { invoiceIds, corrected: false }
        })
        return {
            corrected: result.corrected,
            invoices: await Promise.all(result.invoiceIds.map((id) => this.detail(id))),
        }
    }

    /**
     * Hóa đơn kế toán đang muốn xử lý ("Xử lý hóa đơn" trên màn hóa đơn), kèm lượng đã xuất
     * hóa đơn theo từng dòng đơn (gốc ± các hóa đơn điều chỉnh lượng đã phát hành).
     *
     * Quy tắc như meInvoice / NĐ 70: chỉ xử lý hóa đơn đang hiệu lực; chuỗi đã điều chỉnh thì
     * tiếp tục điều chỉnh, chuỗi đã thay thế thì tiếp tục thay thế; đang có bản nháp thì làm
     * xong bản đó trước.
     */
    async correctionSource(
        db: Prisma.TransactionClient | PrismaService,
        invoiceId: string,
        mode: 'ADJUSTMENT' | 'REPLACEMENT',
    ) {
        const source = await db.salesInvoice.findUnique({
            where: { id: invoiceId },
            include: {
                lines: { orderBy: { lineNo: 'asc' } },
                corrections: {
                    where: { status: { not: SalesInvoiceStatus.CANCELLED } },
                    include: { lines: true },
                },
            },
        })
        if (!source) throw new NotFoundException('SALES_INVOICE_NOT_FOUND')
        if (source.status !== SalesInvoiceStatus.ISSUED || source.documentType === SalesInvoiceDocumentType.ADJUSTMENT) {
            throw new BadRequestException({
                code: 'SALES_INVOICE_NOT_CORRECTABLE',
                message: 'Chỉ xử lý được hóa đơn đang hiệu lực: hóa đơn gốc hoặc hóa đơn thay thế đã phát hành.',
            })
        }
        const pending = source.corrections.find((row) => row.status !== SalesInvoiceStatus.ISSUED)
        if (pending) {
            throw new ConflictException({
                code: 'SALES_INVOICE_CORRECTION_PENDING',
                message: `Hóa đơn đang có ${pending.documentType === SalesInvoiceDocumentType.REPLACEMENT ? 'hóa đơn thay thế' : 'hóa đơn điều chỉnh'} ${pending.invoiceNoInternal} chưa phát hành — phát hành hoặc hủy nó trước.`,
            })
        }
        if (mode === 'REPLACEMENT' && source.corrections.some((row) => row.documentType === SalesInvoiceDocumentType.ADJUSTMENT)) {
            throw new BadRequestException({
                code: 'SALES_INVOICE_ALREADY_ADJUSTED',
                message: 'Hóa đơn đã được xử lý bằng hóa đơn điều chỉnh — lần sau tiếp tục lập điều chỉnh, không thay thế.',
            })
        }
        if (mode === 'ADJUSTMENT' && source.documentType === SalesInvoiceDocumentType.REPLACEMENT) {
            throw new BadRequestException({
                code: 'SALES_INVOICE_ALREADY_REPLACED',
                message: 'Đây là hóa đơn thay thế — sai tiếp thì lập hóa đơn thay thế cho nó, không điều chỉnh.',
            })
        }
        const invoicedQty = new Map<string, Prisma.Decimal>()
        const add = (lineId: string, qty: Prisma.Decimal) =>
            invoicedQty.set(lineId, (invoicedQty.get(lineId) ?? new Prisma.Decimal(0)).plus(qty))
        for (const line of source.lines) add(line.salesOrderLineId, new Prisma.Decimal(line.qty))
        for (const correction of source.corrections) {
            if (correction.documentType !== SalesInvoiceDocumentType.ADJUSTMENT) continue
            const sign = correction.adjustmentDirection === 'DECREASE' ? -1 : 1
            for (const line of correction.lines) {
                if (line.adjustsQty) add(line.salesOrderLineId, new Prisma.Decimal(line.qty).mul(sign))
            }
        }
        return { source, invoicedQty }
    }

    /**
     * Hóa đơn thay thế chỉ sửa thông tin (người mua, tên hàng): chép nguyên hóa đơn cũ, tiền
     * và lượng giữ nguyên nên không cần duyệt — kế toán phát hành luôn như trên meInvoice.
     */
    async createReplacementDraft(
        invoiceId: string,
        input: {
            reason: string
            reasonCode?: number | null
            agreementNo?: string | null
            agreementDate?: string | null
            buyer?: InvoiceCorrectionBuyer
            /** Tên hàng sửa theo số dòng của hóa đơn cũ. */
            descriptions?: Record<number, string>
        },
        actor: ScopedActor,
    ) {
        const reason = input.reason?.trim()
        if (!reason) {
            throw new BadRequestException({ code: 'SALES_CORRECTION_REASON_REQUIRED', message: 'Nhập lý do lập hóa đơn thay thế.' })
        }
        const id = await this.prisma.$transaction(async (tx) => {
            const head = await tx.salesInvoice.findUnique({
                where: { id: invoiceId },
                select: { salesOrderId: true, withdrawalRequest: { select: { salesOrderId: true } } },
            })
            if (!head) throw new NotFoundException('SALES_INVOICE_NOT_FOUND')
            const orderId = head.salesOrderId ?? head.withdrawalRequest?.salesOrderId
            if (orderId) await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${orderId}::uuid FOR UPDATE`
            const { source } = await this.correctionSource(tx, invoiceId, 'REPLACEMENT')
            const lines = source.lines.map((line) => ({
                ...line,
                description: input.descriptions?.[line.lineNo]?.trim() || line.description,
            }))
            const unchanged =
                lines.every((line, index) => line.description === source.lines[index].description) &&
                JSON.stringify(buyerOf(source, input.buyer)) === JSON.stringify(buyerOf(source))
            if (unchanged) {
                throw new BadRequestException({
                    code: 'SALES_CORRECTION_UNCHANGED',
                    message: 'Hóa đơn thay thế chưa sửa gì so với hóa đơn cũ.',
                })
            }
            const created = await this.insertReplacement(tx, {
                source,
                lines,
                totals: source,
                reason,
                reasonCode: input.reasonCode ?? null,
                agreementNo: input.agreementNo ?? null,
                agreementDate: input.agreementDate ?? null,
                buyer: input.buyer,
                salesOrderAdjustmentId: null,
                actor,
            })
            return created.id
        })
        return this.detail(id)
    }

    private async insertReplacement(
        tx: Prisma.TransactionClient,
        args: {
            source: {
                id: string
                salesOrderId: string | null
                withdrawalRequestId: string | null
                legalEntityId: string
                customerPartyId: string
                accountantEmployeeId: string | null
                buyerName: string
                buyerTaxCode: string | null
                buyerAddress: string | null
                buyerEmail: string | null
                currency: string
                paymentTermDays: number | null
                dueDate: Date | null
                invoiceNoInternal: string
                misaInvoiceNo: string | null
                misaSerial: string | null
                invoiceDate: Date
            }
            lines: Array<{
                salesOrderLineId: string
                salesDeliveryLineId: string | null
                productId: string
                description: string
                uom: string
                qty: Prisma.Decimal
                unitPrice: Prisma.Decimal
                discountAmount: Prisma.Decimal
                taxRate: Prisma.Decimal | null
                taxRateName: string | null
                netAmount: Prisma.Decimal
                taxAmount: Prisma.Decimal
                lineTotal: Prisma.Decimal
            }>
            totals: {
                subtotal: Prisma.Decimal
                discountTotal: Prisma.Decimal
                taxTotal: Prisma.Decimal
                grandTotal: Prisma.Decimal
            }
            reason: string
            reasonCode?: number | null
            agreementNo: string | null
            agreementDate: string | null
            buyer?: InvoiceCorrectionBuyer
            salesOrderAdjustmentId: string | null
            actor: ScopedActor
        },
    ) {
        const { source } = args
        const invoiceDate = new Date()
        const sourceNo = source.misaInvoiceNo ?? source.invoiceNoInternal
        const sourceDate = source.invoiceDate.toISOString().slice(0, 10).split('-').reverse().join('/')
        const invoice = await tx.salesInvoice.create({
            data: {
                invoiceNoInternal: await this.nextInvoiceNo(tx, invoiceDate),
                salesOrderId: source.salesOrderId,
                withdrawalRequestId: source.withdrawalRequestId,
                documentType: SalesInvoiceDocumentType.REPLACEMENT,
                originalInvoiceId: source.id,
                salesOrderAdjustmentId: args.salesOrderAdjustmentId,
                status: SalesInvoiceStatus.DRAFT,
                legalEntityId: source.legalEntityId,
                customerPartyId: source.customerPartyId,
                accountantEmployeeId: source.accountantEmployeeId,
                ...buyerOf(source, args.buyer),
                currency: source.currency,
                subtotal: args.totals.subtotal,
                discountTotal: args.totals.discountTotal,
                taxTotal: args.totals.taxTotal,
                grandTotal: args.totals.grandTotal,
                invoiceDate,
                paymentTermDays: source.paymentTermDays,
                dueDate: source.dueDate,
                note: `Thay thế cho hóa đơn số ${sourceNo}${source.misaSerial ? ` ký hiệu ${source.misaSerial}` : ''} ngày ${sourceDate}. Lý do: ${args.reason}`,
                correctionReason: args.reason,
                adjustReplaceReasonCode: args.reasonCode ?? DEFAULT_ADJUST_REPLACE_REASON,
                agreementNo: args.agreementNo?.trim() || null,
                agreementDate: args.agreementDate ? new Date(args.agreementDate) : null,
                createdById: args.actor.userId,
                lines: {
                    create: args.lines.map((line, index) => ({
                        lineNo: index + 1,
                        salesOrderLineId: line.salesOrderLineId,
                        salesDeliveryLineId: line.salesDeliveryLineId,
                        productId: line.productId,
                        description: line.description,
                        uom: line.uom,
                        qty: line.qty,
                        unitPrice: line.unitPrice,
                        discountAmount: line.discountAmount,
                        taxRate: line.taxRate,
                        taxRateName: line.taxRateName,
                        netAmount: line.netAmount,
                        taxAmount: line.taxAmount,
                        lineTotal: line.lineTotal,
                    })),
                },
            },
            select: { id: true },
        })
        await this.events.record(tx, {
            entityType: 'SALES_INVOICE',
            entityId: invoice.id,
            eventType: 'CREATE_REPLACEMENT',
            toStatus: SalesInvoiceStatus.DRAFT,
            actorId: args.actor.userId,
            reason: args.reason,
            metadata: { originalInvoiceId: source.id, salesOrderAdjustmentId: args.salesOrderAdjustmentId },
        })
        return invoice
    }

    /**
     * Khoản phải thu mà hóa đơn điều chỉnh giảm được trừ vào: của hóa đơn gốc và của các
     * hóa đơn điều chỉnh tăng đã phát hành cho nó. Đợt đến hạn muộn nhất trừ trước.
     */
    private async creditTargets(db: Prisma.TransactionClient | PrismaService, originalInvoiceId: string) {
        return db.receivableOpenItem.findMany({
            where: {
                status: { not: 'VOIDED' },
                outstandingAmount: { gt: 0 },
                salesInvoice: {
                    status: SalesInvoiceStatus.ISSUED,
                    OR: [
                        { id: originalInvoiceId },
                        { originalInvoiceId, adjustmentDirection: 'INCREASE' },
                    ],
                },
            },
            orderBy: [{ dueDate: { sort: 'desc', nulls: 'last' } }, { installmentNo: 'desc' }],
        })
    }

    /**
     * Hóa đơn giảm chỉ trừ được vào phần khách CHƯA trả. Khách đã trả đủ thì phải đảo bớt
     * khoản thu (tiền quay về chưa phân bổ) rồi mới phát hành — hệ thống chưa có số dư
     * trả trước cho khách để đẩy phần dư vào.
     */
    private async assertCreditFits(
        db: Prisma.TransactionClient | PrismaService,
        originalInvoiceId: string,
        amount: Prisma.Decimal,
    ) {
        const items = await this.creditTargets(db, originalInvoiceId)
        const outstanding = items.reduce((sum, item) => sum.plus(item.outstandingAmount), new Prisma.Decimal(0))
        if (outstanding.lessThan(amount)) {
            throw new BadRequestException({
                code: 'SALES_ADJUSTMENT_CREDIT_EXCEEDS_OUTSTANDING',
                message: `Hóa đơn giảm ${amount.toString()} nhưng công nợ còn phải thu của hóa đơn gốc chỉ còn ${outstanding.toString()}. Đảo bớt khoản thu của khách ở màn công nợ rồi phát hành lại.`,
            })
        }
    }

    /** Ghi giảm công nợ cho hóa đơn điều chỉnh giảm — bút CREDIT_NOTE, không sửa sổ cũ. */
    private async applyAdjustmentCredit(
        tx: Prisma.TransactionClient,
        invoice: { id: string; originalInvoiceId: string; grandTotal: Prisma.Decimal },
        effectiveAt: Date,
    ) {
        await this.assertCreditFits(tx, invoice.originalInvoiceId, invoice.grandTotal)
        let remaining = new Prisma.Decimal(invoice.grandTotal)
        for (const target of await this.creditTargets(tx, invoice.originalInvoiceId)) {
            if (!remaining.greaterThan(0)) break
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'receivable:' + target.id}))`
            const item = await tx.receivableOpenItem.findUniqueOrThrow({ where: { id: target.id } })
            const take = Prisma.Decimal.min(remaining, item.outstandingAmount)
            if (!take.greaterThan(0)) continue
            await tx.receivableLedgerEntry.create({
                data: {
                    openItemId: item.id,
                    type: 'CREDIT_NOTE',
                    amountDelta: take.negated(),
                    idempotencyKey: `receivable-adjustment:${invoice.id}:${item.id}`,
                    effectiveAt,
                },
            })
            const outstandingAmount = new Prisma.Decimal(item.outstandingAmount).minus(take)
            await tx.receivableOpenItem.update({
                where: { id: item.id },
                data: {
                    outstandingAmount,
                    status: outstandingAmount.isZero() ? 'SETTLED' : 'PARTIALLY_SETTLED',
                    version: { increment: 1 },
                },
            })
            remaining = remaining.minus(take)
        }
    }

    /**
     * Công nợ chuyển sang hóa đơn thay thế thế nào.
     *
     * Tiền khách đã trả nằm yên trên khoản phải thu của hóa đơn cũ (lịch sử thu tiền không bị
     * xáo trộn). Hóa đơn mới nhận phần CÒN PHẢI THU theo đúng từng đợt cũ, cộng/trừ phần chênh:
     * tăng thì dồn vào đợt cuối, giảm thì trừ từ đợt đến hạn muộn nhất trước — như hóa đơn
     * điều chỉnh giảm. Khách đã trả nhiều hơn hóa đơn mới thì chặn, vì hệ thống chưa có số dư
     * trả trước để giữ phần thừa.
     */
    private async replacementReceivablePlan(
        db: Prisma.TransactionClient | PrismaService,
        oldInvoiceId: string,
        newTotal: Prisma.Decimal,
        fallbackDueDate: Date | null,
    ) {
        const items = await db.receivableOpenItem.findMany({
            where: { salesInvoiceId: oldInvoiceId, status: { not: 'VOIDED' } },
            orderBy: { installmentNo: 'asc' },
        })
        const zero = new Prisma.Decimal(0)
        const billed = items.reduce((sum, item) => sum.plus(item.originalAmount), zero)
        const paid = items.reduce((sum, item) => sum.plus(item.originalAmount).minus(item.outstandingAmount), zero)
        if (new Prisma.Decimal(newTotal).lessThan(paid)) {
            throw new BadRequestException({
                code: 'SALES_REPLACEMENT_BELOW_PAID',
                message: `Khách đã trả ${paid.toString()} trên hóa đơn cũ, nhiều hơn hóa đơn thay thế ${newTotal.toString()}. Đảo bớt khoản thu ở màn công nợ rồi phát hành lại.`,
            })
        }
        const rows = items.map((item) => ({
            installmentNo: item.installmentNo,
            dueDate: item.dueDate ?? fallbackDueDate,
            amount: new Prisma.Decimal(item.outstandingAmount),
        }))
        if (!rows.length) rows.push({ installmentNo: 1, dueDate: fallbackDueDate, amount: zero })
        let delta = new Prisma.Decimal(newTotal).minus(billed)
        if (delta.greaterThan(0)) {
            rows[rows.length - 1].amount = rows[rows.length - 1].amount.plus(delta)
        } else if (delta.lessThan(0)) {
            const latestFirst = [...rows].sort(
                (a, b) => (b.dueDate?.getTime() ?? Infinity) - (a.dueDate?.getTime() ?? Infinity) || b.installmentNo - a.installmentNo,
            )
            for (const row of latestFirst) {
                const take = Prisma.Decimal.min(row.amount, delta.negated())
                row.amount = row.amount.minus(take)
                delta = delta.plus(take)
                if (delta.isZero()) break
            }
        }
        return { items, rows: rows.filter((row) => row.amount.greaterThan(0)) }
    }

    /**
     * Hóa đơn thay thế vừa phát hành: hóa đơn cũ thành REPLACED, phần còn phải thu của nó
     * chuyển sang hóa đơn mới. Trả về false nếu hóa đơn cũ đã không còn ISSUED (đã có ai xử lý).
     */
    private async applyReplacement(
        tx: Prisma.TransactionClient,
        invoice: {
            id: string
            originalInvoiceId: string | null
            invoiceNoInternal: string
            grandTotal: Prisma.Decimal
            currency: string
            legalEntityId: string
            customerPartyId: string
            dueDate: Date | null
        },
        issuedAt: Date,
        actor: ScopedActor,
    ) {
        const oldId = invoice.originalInvoiceId!
        const moved = await tx.salesInvoice.updateMany({
            where: { id: oldId, status: SalesInvoiceStatus.ISSUED },
            data: { status: SalesInvoiceStatus.REPLACED, replacedAt: issuedAt, version: { increment: 1 } },
        })
        // MISA đã phát hành rồi thì không được làm hỏng bước ghi nhận: hóa đơn cũ đã đổi trạng
        // thái (ví dụ vừa bị hủy) thì chỉ mở công nợ cho hóa đơn mới theo cách tính bên dưới.
        const old = await tx.salesInvoice.findUniqueOrThrow({
            where: { id: oldId },
            select: { invoiceNoInternal: true, misaInvoiceNo: true },
        })
        for (const item of await tx.receivableOpenItem.findMany({
            where: { salesInvoiceId: oldId, status: { not: 'VOIDED' } },
            select: { id: true },
        })) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'receivable:' + item.id}))`
        }
        const plan = await this.replacementReceivablePlan(tx, oldId, invoice.grandTotal, invoice.dueDate)
        for (const item of plan.items) {
            const outstanding = new Prisma.Decimal(item.outstandingAmount)
            if (!outstanding.greaterThan(0)) continue
            // Sổ chỉ ghi thêm: lần ghi nhận trước (đã bị đảo) vẫn giữ khóa. Bút cũ còn hiệu lực
            // thì không trừ lần nữa; đã bị đảo thì ghi bút mới với khóa đánh số tiếp.
            const baseKey = `receivable-invoice-replaced:${invoice.id}:${item.id}`
            const previous = await tx.receivableLedgerEntry.findMany({
                where: { idempotencyKey: { startsWith: baseKey } },
                select: { id: true, reversedBy: { select: { id: true } } },
            })
            if (previous.some((entry) => !entry.reversedBy)) continue
            await tx.receivableLedgerEntry.create({
                data: {
                    openItemId: item.id,
                    type: 'CREDIT_NOTE',
                    amountDelta: outstanding.negated(),
                    idempotencyKey: previous.length ? `${baseKey}:${previous.length + 1}` : baseKey,
                    effectiveAt: issuedAt,
                },
            })
            const paid = new Prisma.Decimal(item.originalAmount).minus(outstanding)
            await tx.receivableOpenItem.update({
                where: { id: item.id },
                data: {
                    outstandingAmount: 0,
                    status: paid.greaterThan(0) ? 'SETTLED' : 'VOIDED',
                    version: { increment: 1 },
                },
            })
        }
        const oldNo = old.misaInvoiceNo ?? old.invoiceNoInternal
        // Số đợt là duy nhất theo hóa đơn kể cả dòng đã hủy (sổ chỉ ghi thêm, không xóa):
        // đợt nào đã bị một dòng cũ chiếm thì dùng số kế tiếp còn trống.
        const taken = new Set(
            (await tx.receivableOpenItem.findMany({ where: { salesInvoiceId: invoice.id }, select: { installmentNo: true } }))
                .map((row) => row.installmentNo),
        )
        let nextFree = Math.max(0, ...taken) + 1
        for (const row of plan.rows) {
            const installmentNo = taken.has(row.installmentNo) ? nextFree++ : row.installmentNo
            taken.add(installmentNo)
            await this.receivables.openItemForOrder(tx, {
                salesInvoiceId: invoice.id,
                installmentNo,
                amount: row.amount,
                currency: invoice.currency,
                legalEntityId: invoice.legalEntityId,
                customerPartyId: invoice.customerPartyId,
                dueDate: row.dueDate,
                note: `Hóa đơn thay thế ${invoice.invoiceNoInternal} cho HĐ ${oldNo} - đợt ${row.installmentNo}`,
                actorId: actor.userId,
                effectiveAt: issuedAt,
            })
        }
        return moved.count === 1
    }

    /** Hóa đơn điều chỉnh vừa phát hành/hủy: cập nhật phần "Điều chỉnh HĐ" của phiếu DCBH. */
    private async syncAdjustmentInvoiceState(tx: Prisma.TransactionClient, salesOrderAdjustmentId: string) {
        const adjustment = await tx.salesOrderAdjustment.findUniqueOrThrow({
            where: { id: salesOrderAdjustmentId },
            include: {
                invoices: {
                    where: { status: { not: SalesInvoiceStatus.CANCELLED } },
                    select: { status: true },
                },
            },
        })
        const done =
            adjustment.invoices.length > 0 &&
            adjustment.invoices.every((row) => row.status === SalesInvoiceStatus.ISSUED)
        const now = new Date()
        await tx.salesOrderAdjustment.update({
            where: { id: salesOrderAdjustmentId },
            data: {
                invoiceCorrectedAt: done ? (adjustment.invoiceCorrectedAt ?? now) : null,
                // Phiếu "Đã áp dụng" khi xong cả hóa đơn lẫn phần kho (nếu có).
                appliedAt:
                    done && (!adjustment.requiresWarehouseCorrection || adjustment.warehouseCorrectedAt)
                        ? (adjustment.appliedAt ?? now)
                        : null,
            },
        })
    }

    /**
     * Số liệu công nợ của khách tại thời điểm sắp xuất một hóa đơn.
     *
     * Chỉ để HIỂN THỊ (cột "Công nợ" ở tab Chưa xuất HĐ). Không còn dùng để chặn phát
     * hành: bán rồi thì luật buộc phải lập hóa đơn, chặn ở đây vừa không cứu được đồng
     * nào — xăng đã ra khỏi bồn — vừa đẩy công ty vào chỗ lập hóa đơn sai thời điểm.
     * Chốt chặn tín dụng thuộc về bước duyệt đơn / giữ hàng.
     */
    private async invoiceCreditAssessment(invoice: {
        id: string
        customerPartyId: string
        documentType: SalesInvoiceDocumentType
        grandTotal: Prisma.Decimal
    }) {
        if (
            process.env.SALES_CREDIT_LIMIT_CHECK === '0' ||
            invoice.documentType !== SalesInvoiceDocumentType.ORIGINAL
        ) {
            return null
        }
        const credit = await this.checks.creditStatus(this.prisma, invoice.customerPartyId)
        const actualDebtBefore = new Prisma.Decimal(credit.receivableOutstanding)
        const actualDebtAfter = actualDebtBefore.plus(invoice.grandTotal)
        const limit = credit.limit == null ? null : new Prisma.Decimal(credit.limit)
        const exceededBy = limit == null
            ? new Prisma.Decimal(0)
            : Prisma.Decimal.max(actualDebtAfter.minus(limit), 0)
        const committedUninvoicedAmount = Prisma.Decimal.max(
            new Prisma.Decimal(credit.exposure).minus(actualDebtBefore),
            0,
        )
        const riskCodes = [
            ...(credit.overdueAmount.greaterThan(0) ? ['CUSTOMER_HAS_OVERDUE_DEBT'] : []),
            ...(exceededBy.greaterThan(0) ? ['CREDIT_LIMIT_EXCEEDED'] : []),
        ]
        const snapshot = {
            invoiceId: invoice.id,
            customerPartyId: invoice.customerPartyId,
            actualDebtBefore: actualDebtBefore.toString(),
            overdueAmount: credit.overdueAmount.toString(),
            committedUninvoicedAmount: committedUninvoicedAmount.toString(),
            invoiceAmount: invoice.grandTotal.toString(),
            actualDebtAfter: actualDebtAfter.toString(),
            creditLimit: limit?.toString() ?? null,
            exceededBy: exceededBy.toString(),
            riskCodes,
        }
        // The hash protects the credit figures at confirmation time. It must
        // not depend on the temporary invoice id: a source invoice can be
        // rebuilt after a preflight validation failure, while the customer
        // debt snapshot is still the same.
        const { invoiceId: _invoiceId, ...hashSnapshot } = snapshot
        return {
            ...snapshot,
            snapshotHash: createHash('sha256').update(JSON.stringify(hashSnapshot)).digest('hex'),
        }
    }

    private async confirmDayTradePurchaseInvoice(
        invoice: { id: string; salesOrderId: string | null },
        actor: ScopedActor,
        dto: IssueSalesInvoiceDto,
    ) {
        if (!invoice.salesOrderId) return
        const readiness = await this.dayTradePurchaseReadiness(this.prisma, invoice.salesOrderId)
        if (!readiness || readiness.hasPostedSupplierInvoice) return
        if (!dto.overrideMissingPurchaseInvoice) {
            throw new ConflictException({
                code: 'PURCHASE_INVOICE_CONFIRMATION_REQUIRED',
                message: 'Đơn đối ứng chưa có hóa đơn đầu vào đã ghi sổ. Kế toán cần xác nhận giá vốn đang tạm tính trước khi phát hành hóa đơn bán.',
                detail: { salesOrderId: invoice.salesOrderId, costStatus: 'PROVISIONAL' },
            })
        }
        await this.prisma.$transaction((tx) =>
            this.events.record(tx, {
                entityType: 'SALES_INVOICE',
                entityId: invoice.id,
                eventType: 'PURCHASE_INVOICE_PENDING_CONFIRMED',
                actorId: actor.userId,
                metadata: { salesOrderId: invoice.salesOrderId, costStatus: 'PROVISIONAL' },
            }),
        )
    }

    /** Payload gửi MISA, dùng chung cho cả lập nháp lẫn phát hành. */
    private misaRequestFor(invoice: {
        invoiceNoInternal: string
        invoiceDate: Date
        customer?: { code: string } | null
        buyerName: string
        buyerTaxCode: string | null
        buyerAddress: string | null
        buyerEmail: string | null
        currency: string
        subtotal: Prisma.Decimal
        discountTotal: Prisma.Decimal
        taxTotal: Prisma.Decimal
        grandTotal: Prisma.Decimal
        lines: Array<{
            lineNo: number
            description: string
            uom: string
            qty: Prisma.Decimal
            unitPrice: Prisma.Decimal
            discountAmount: Prisma.Decimal
            taxRate: Prisma.Decimal | null
            taxRateName: string | null
            netAmount: Prisma.Decimal
            taxAmount: Prisma.Decimal
            lineTotal: Prisma.Decimal
            product?: { code: string } | null
        }>
    }) {
        return {
            transactionId: invoice.invoiceNoInternal,
            invoiceDate: invoice.invoiceDate.toISOString().slice(0, 10),
            buyerCode: invoice.customer?.code ?? null,
            buyerName: invoice.buyerName,
            buyerTaxCode: invoice.buyerTaxCode,
            buyerAddress: invoice.buyerAddress,
            buyerEmail: invoice.buyerEmail,
            currency: invoice.currency,
            subtotal: invoice.subtotal.toString(),
            discountTotal: invoice.discountTotal.toString(),
            taxTotal: invoice.taxTotal.toString(),
            grandTotal: invoice.grandTotal.toString(),
            lines: invoice.lines.map((line) => ({
                lineNo: line.lineNo,
                itemCode: line.product?.code ?? null,
                description: line.description,
                uom: line.uom,
                qty: line.qty.toString(),
                unitPrice: line.unitPrice.toString(),
                discountAmount: line.discountAmount.toString(),
                taxRate: line.taxRate?.toString() ?? null,
                taxRateName: line.taxRateName,
                netAmount: line.netAmount.toString(),
                taxAmount: line.taxAmount.toString(),
                lineTotal: line.lineTotal.toString(),
            })),
        }
    }

    /**
     * Publishes to MISA. Safe to call again after a crash: it asks MISA about the transaction
     * key first, so an invoice that already went out is recovered instead of duplicated.
     */
    async issue(invoiceId: string, actor: ScopedActor, dto: IssueSalesInvoiceDto = {}) {
        const invoice = await this.prisma.salesInvoice.findUnique({
            where: { id: invoiceId },
            include: {
                // Mã hàng / mã khách đi kèm lên MISA (ItemCode, BuyerCode).
                lines: { orderBy: { lineNo: 'asc' }, include: { product: { select: { code: true } } } },
                customer: { select: { code: true } },
                originalInvoice: {
                    select: {
                        id: true,
                        status: true,
                        invoiceNoInternal: true,
                        misaInvoiceNo: true,
                        misaTemplateNo: true,
                        misaSerial: true,
                        misaEnvironment: true, misaMock: true,
                        invoiceDate: true,
                        issuedAt: true,
                    },
                },
            },
        })
        if (!invoice) throw new NotFoundException('SALES_INVOICE_NOT_FOUND')
        if (invoice.status === SalesInvoiceStatus.ISSUED) return this.detail(invoiceId)
        if (invoice.status === SalesInvoiceStatus.CANCELLED) {
            throw new BadRequestException({
                code: 'SALES_INVOICE_CANCELLED',
                message: 'Hóa đơn đã hủy, không phát hành lại được.',
            })
        }

        const provider = await this.misa.publicationContext()
        if ((dto.expectedProviderFingerprint && dto.expectedProviderFingerprint !== provider.misaProviderKey) ||
            (invoice.misaProviderKey && invoice.misaProviderKey !== provider.misaProviderKey)) {
            throw new ConflictException('Tài khoản, môi trường hoặc ký hiệu MISA đã đổi. Chưa gửi hóa đơn. Kiểm tra cấu hình phát hành.')
        }
        // Kiểm trước khi động vào MISA: đã gửi đi rồi thì không rút lại được nữa.
        let adjustmentReference: MisaAdjustmentReference | undefined
        if (invoice.documentType !== SalesInvoiceDocumentType.ORIGINAL) {
            const original = invoice.originalInvoice
            if (!original || original.status !== SalesInvoiceStatus.ISSUED) {
                throw new BadRequestException({
                    code: 'SALES_INVOICE_ORIGINAL_NOT_ISSUED',
                    message: 'Hóa đơn gốc không còn ở trạng thái đã phát hành — không phát hành điều chỉnh / thay thế được.',
                })
            }
            if (original.misaEnvironment && (original.misaEnvironment !== provider.misaEnvironment || original.misaMock !== provider.misaMock)) {
                throw new ConflictException('Hóa đơn gốc thuộc môi trường MISA khác. Chưa gửi điều chỉnh hoặc thay thế.')
            }
            if (invoice.adjustmentDirection === 'DECREASE') {
                await this.assertCreditFits(this.prisma, original.id, invoice.grandTotal)
            }
            if (invoice.documentType === SalesInvoiceDocumentType.REPLACEMENT) {
                // Chặn trước MISA: khách đã trả nhiều hơn hóa đơn thay thế thì không chuyển nợ được.
                await this.replacementReceivablePlan(this.prisma, original.id, invoice.grandTotal, invoice.dueDate)
            }
            adjustmentReference = this.correctionReference(invoice)
        } else {
            await this.confirmDayTradePurchaseInvoice(invoice, actor, dto)
            // Read-only allocation validation BEFORE MISA. Edited quantities must
            // have enough traceable stock for the eventual accounting posting.
            await this.prisma.$transaction(tx => this.accountingInventory.postSalesInvoice(tx, { salesInvoiceId: invoiceId, validateOnly: true }))
        }

        const attempt =
            (await this.prisma.salesInvoiceIssuance.count({
                where: { salesInvoiceId: invoiceId, action: 'PUBLISH' },
            })) + 1
        const transactionKey = invoice.invoiceNoInternal

        const previous = attempt > 1 ? await this.prisma.salesInvoiceIssuance.findMany({
            where: { salesInvoiceId: invoiceId, action: 'PUBLISH' },
            select: { status: true, errorCode: true, httpStatus: true },
        }) : []
        const claim = await this.prisma.salesInvoice.updateMany({
            where: { id: invoiceId, version: invoice.version, OR: [
                { status: { in: [SalesInvoiceStatus.DRAFT, SalesInvoiceStatus.ISSUE_FAILED] } },
                { status: SalesInvoiceStatus.PENDING_ISSUE, updatedAt: { lt: new Date(Date.now() - 5 * 60_000) } },
            ] },
            data: { ...provider, status: SalesInvoiceStatus.PENDING_ISSUE, version: { increment: 1 } },
        })
        if (claim.count !== 1) throw new ConflictException({ code: 'INVOICE_ISSUE_IN_PROGRESS', message: 'Hóa đơn đang được phát hành hoặc đã thay đổi. Tải lại trạng thái trước khi thử tiếp.' })

        // Recovery first: a previous attempt may have reached MISA before we crashed.
        if (attempt > 1) {
            const statusLog = await this.prisma.salesInvoiceIssuance.create({
                data: {
                    salesInvoiceId: invoiceId,
                    attempt,
                    action: 'GET_STATUS',
                    status: 'STARTED',
                    requestPayload: { transactionId: transactionKey } as Prisma.InputJsonObject,
                },
            })
            let known
            try {
                known = await this.misa.getStatus(transactionKey, provider.misaProviderKey)
            } catch (error) {
                // MISA unreachable: leave the invoice failed and say so, never publish blind.
                const message = error instanceof Error ? error.message : String(error)
                await this.prisma.salesInvoiceIssuance.update({
                    where: { id: statusLog.id },
                    data: {
                        status: 'FAILED',
                        errorMessage: message.slice(0, 2000),
                        finishedAt: new Date(),
                    },
                })
                await this.markFailed(invoiceId, 'MISA_STATUS_UNAVAILABLE', message, actor)
                throw error
            }
            await this.prisma.salesInvoiceIssuance.update({
                where: { id: statusLog.id },
                data: {
                    status: 'SUCCESS',
                    responsePayload: this.misa.maskPayload(known) as Prisma.InputJsonObject,
                    finishedAt: new Date(),
                },
            })
            if (known.published) {
                return this.recordIssued(invoiceId, known, actor, 'RECOVERED')
            }
            // An empty status response cannot disprove an earlier successful or uncertain publication.
            if (known.processing || !previous.length || previous.some(unresolvedPublish)) {
                const message = known.processing
                    ? 'MISA đang xử lý. Chưa gửi lại hóa đơn. Hãy kiểm tra trạng thái sau.'
                    : 'Lần gửi trước có thể đã phát hành. Hệ thống chỉ tra cứu, không gửi lại. Kiểm tra RefID ' + transactionKey + ' trên meInvoice.'
                const code = known.processing ? 'MISA_STILL_PROCESSING' : 'MISA_VERIFY_PREVIOUS'
                await this.markFailed(invoiceId, code, message, actor)
                throw new ConflictException({ code, message })
            }
        }

        const request = { ...this.misaRequestFor(invoice), adjustment: adjustmentReference, expectedProviderFingerprint: provider.misaProviderKey }

        // Log before the call so a crash mid-flight is visible in the audit trail.
        const log = await this.prisma.salesInvoiceIssuance.create({
            data: {
                salesInvoiceId: invoiceId,
                attempt,
                action: 'PUBLISH',
                status: 'STARTED',
                requestPayload: this.misa.maskPayload(request) as Prisma.InputJsonObject,
            },
        })

        let result
        try {
            result = await this.misa.publish(request)
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            await this.prisma.salesInvoiceIssuance.update({
                where: { id: log.id },
                data: { status: 'FAILED', errorMessage: message.slice(0, 2000), finishedAt: new Date() },
            })
            await this.markFailed(invoiceId, 'MISA_CALL_FAILED', message, actor)
            throw new ConflictException({
                code: 'MISA_PUBLISH_FAILED',
                message: `Gọi MISA thất bại: ${message}`,
            })
        }

        await this.prisma.salesInvoiceIssuance.update({
            where: { id: log.id },
            data: {
                status: result.ok ? 'SUCCESS' : 'FAILED',
                responsePayload: this.misa.maskPayload(result.raw) as Prisma.InputJsonObject,
                httpStatus: result.httpStatus ?? null,
                errorCode: result.errorCode ?? null,
                errorMessage: result.errorMessage ?? null,
                finishedAt: new Date(),
            },
        })

        if (!result.ok) {
            await this.markFailed(invoiceId, result.errorCode, result.errorMessage, actor)
            throw new ConflictException({
                code: 'MISA_PUBLISH_REJECTED',
                message: result.errorMessage ?? 'MISA từ chối phát hành hóa đơn.',
                errorCode: result.errorCode,
                retryable: isRetryableMisaError(result.errorCode),
            })
        }

        return this.recordIssued(
            invoiceId,
            {
                invoiceNo: result.invoiceNo,
                templateNo: result.templateNo,
                serial: result.serial,
                // MISA trả một TransactionID riêng cho nhóm API tra cứu/PDF.
                // Phải lưu đúng mã này; RefID nội bộ chỉ dùng để chống phát hành trùng.
                misaTransactionId: result.misaTransactionId,
            },
            actor,
            'PUBLISHED',
        )
    }

    /**
     * Ghi nhận hóa đơn MISA đã phát hành. Hỏng ở bước này (lỗi dữ liệu bên mình) thì hóa đơn
     * không được kẹt mãi ở "Đang phát hành": chuyển "Phát hành lỗi" kèm lời giải thích; Thử lại
     * sẽ hỏi MISA trước, thấy đã ra thì chỉ ghi nhận, không gửi lại.
     */
    private async recordIssued(
        invoiceId: string,
        misaResult: Parameters<SalesInvoicesService['markIssued']>[1],
        actor: ScopedActor,
        eventType: string,
    ) {
        try {
            return await this.markIssued(invoiceId, misaResult, actor, eventType)
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const explained = `MISA đã phát hành${misaResult.invoiceNo ? ` số ${misaResult.invoiceNo}` : ''} nhưng hệ thống chưa ghi nhận được (${message.slice(0, 300)}). Bấm Thử lại để ghi nhận — không phát hành lại.`
            const attempt = await this.prisma.salesInvoiceIssuance.count({ where: { salesInvoiceId: invoiceId, action: 'PUBLISH' } })
            await this.prisma.salesInvoiceIssuance.create({
                data: {
                    salesInvoiceId: invoiceId,
                    attempt,
                    action: 'RECORD',
                    status: 'FAILED',
                    errorCode: 'LOCAL_RECORD_FAILED',
                    errorMessage: explained.slice(0, 2000),
                    finishedAt: new Date(),
                },
            })
            await this.markFailed(invoiceId, 'LOCAL_RECORD_FAILED', explained, actor)
            throw error
        }
    }

    /** Records success and opens the receivable in one transaction. */
    private async markIssued(
        invoiceId: string,
        misaResult: {
            invoiceNo?: string
            templateNo?: string
            serial?: string
            /** Mã giao dịch do MISA sinh; luồng khôi phục không có nên để trống được. */
            misaTransactionId?: string
        },
        actor: ScopedActor,
        eventType: string,
    ) {
        await this.prisma.$transaction(async (tx) => {
            const invoice = await tx.salesInvoice.findUniqueOrThrow({
                where: { id: invoiceId },
                include: {
                    salesOrder: {
                        select: {
                            id: true,
                            orderNo: true,
                            createdById: true,
                            submittedById: true,
                            paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
                        },
                    },
                    withdrawalRequest: {
                        select: {
                            id: true,
                            requestNo: true,
                            createdById: true,
                            submittedById: true,
                            salesOrder: {
                                select: {
                                    paymentPlans: {
                                        orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }],
                                    },
                                },
                            },
                        },
                    },
                },
            })
            if (invoice.status === SalesInvoiceStatus.ISSUED) return

            const issuedAt = new Date()
            await tx.salesInvoice.update({
                where: { id: invoiceId },
                data: {
                    status: SalesInvoiceStatus.ISSUED,
                    // Mã của MISA nếu có; chưa có thì giữ RefID của mình để không mất khóa tra cứu.
                    misaTransactionId: misaResult.misaTransactionId ?? invoice.invoiceNoInternal,
                    misaInvoiceNo: misaResult.invoiceNo ?? null,
                    misaTemplateNo: misaResult.templateNo ?? null,
                    misaSerial: misaResult.serial ?? null,
                    issuedAt,
                    version: { increment: 1 },
                },
            })
            // Đã phát hành thì việc "phát hành lại" của mọi lần lỗi trước phải đóng — kể cả hóa đơn
            // thay thế / điều chỉnh, vốn kết thúc sớm ở dưới mà không gửi thông báo "đã phát hành".
            await this.notificationOutbox.resolveWorkItems(
                [{ sourceType: 'SALES_INVOICE', sourceId: invoiceId, actions: ['RETRY_SALES_INVOICE'] }],
                tx,
            )

            if (invoice.documentType === SalesInvoiceDocumentType.REPLACEMENT) {
                // Như hóa đơn điều chỉnh, hóa đơn thay thế không ghi sổ kho-kế toán: hàng đã
                // ra theo bút của hóa đơn cũ, bút đó giữ nguyên.
                const replaced = await this.applyReplacement(tx, invoice, issuedAt, actor)
                if (invoice.salesOrderAdjustmentId) {
                    await this.syncAdjustmentInvoiceState(tx, invoice.salesOrderAdjustmentId)
                }
                await this.events.record(tx, {
                    entityType: 'SALES_INVOICE',
                    entityId: invoiceId,
                    eventType,
                    toStatus: SalesInvoiceStatus.ISSUED,
                    actorId: actor.userId,
                    metadata: {
                        misaInvoiceNo: misaResult.invoiceNo ?? null,
                        documentType: invoice.documentType,
                        replacedInvoiceId: invoice.originalInvoiceId,
                    },
                })
                if (replaced) {
                    await this.events.record(tx, {
                        entityType: 'SALES_INVOICE',
                        entityId: invoice.originalInvoiceId!,
                        eventType: 'REPLACED',
                        fromStatus: SalesInvoiceStatus.ISSUED,
                        toStatus: SalesInvoiceStatus.REPLACED,
                        actorId: actor.userId,
                        metadata: { replacementInvoiceId: invoiceId },
                    })
                }
                return
            }

            if (invoice.documentType === SalesInvoiceDocumentType.ADJUSTMENT) {
                // Hóa đơn điều chỉnh không ghi sổ kho-kế toán (postSalesInvoice): bút đó
                // tính theo lượng xuất và lô, còn điều chỉnh chủ yếu là chênh tiền.
                if (invoice.adjustmentDirection === 'DECREASE') {
                    await this.applyAdjustmentCredit(
                        tx,
                        { id: invoice.id, originalInvoiceId: invoice.originalInvoiceId!, grandTotal: invoice.grandTotal },
                        issuedAt,
                    )
                } else {
                    await this.receivables.openItemForOrder(tx, {
                        salesInvoiceId: invoiceId,
                        installmentNo: 1,
                        amount: invoice.grandTotal,
                        currency: invoice.currency,
                        legalEntityId: invoice.legalEntityId,
                        customerPartyId: invoice.customerPartyId,
                        dueDate: invoice.dueDate,
                        note: `Hóa đơn điều chỉnh tăng ${invoice.invoiceNoInternal}`,
                        actorId: actor.userId,
                        effectiveAt: issuedAt,
                    })
                }
                if (invoice.salesOrderAdjustmentId) {
                    await this.syncAdjustmentInvoiceState(tx, invoice.salesOrderAdjustmentId)
                }
                await this.events.record(tx, {
                    entityType: 'SALES_INVOICE',
                    entityId: invoiceId,
                    eventType,
                    toStatus: SalesInvoiceStatus.ISSUED,
                    actorId: actor.userId,
                    metadata: {
                        misaInvoiceNo: misaResult.invoiceNo ?? null,
                        documentType: invoice.documentType,
                        adjustmentDirection: invoice.adjustmentDirection,
                    },
                })
                return
            }

            // Mỗi đợt trong lịch thanh toán trở thành một khoản phải thu riêng. Với hóa đơn
            // rút từng phần, tỷ lệ vẫn được áp trên đúng giá trị của hóa đơn lần rút đó.
            await this.accountingInventory.postSalesInvoice(tx, {
                salesInvoiceId: invoiceId,
                actorId: actor.userId,
                effectiveAt: issuedAt,
            })

            const paymentPlans =
                invoice.salesOrder?.paymentPlans ??
                invoice.withdrawalRequest?.salesOrder?.paymentPlans ??
                []
            if (!paymentPlans.length) {
                await this.receivables.openItemForOrder(tx, {
                    salesInvoiceId: invoiceId,
                    installmentNo: 1,
                    amount: invoice.grandTotal,
                    currency: invoice.currency,
                    legalEntityId: invoice.legalEntityId,
                    customerPartyId: invoice.customerPartyId,
                    dueDate: invoice.dueDate,
                    note: `Hóa đơn ${invoice.invoiceNoInternal}`,
                    actorId: actor.userId,
                    effectiveAt: issuedAt,
                })
            } else {
                const amountWeightTotal = paymentPlans.reduce(
                    (sum, plan) => sum.plus(plan.amount ?? 0),
                    new Prisma.Decimal(0),
                )
                let allocated = new Prisma.Decimal(0)
                for (const [index, plan] of paymentPlans.entries()) {
                    const isLast = index === paymentPlans.length - 1
                    const weight = plan.percent
                        ? new Prisma.Decimal(plan.percent).div(100)
                        : new Prisma.Decimal(plan.amount ?? 0).div(amountWeightTotal)
                    const amount = isLast
                        ? new Prisma.Decimal(invoice.grandTotal).minus(allocated)
                        : new Prisma.Decimal(invoice.grandTotal).mul(weight).toDecimalPlaces(2)
                    allocated = allocated.plus(amount)
                    await this.receivables.openItemForOrder(tx, {
                        salesInvoiceId: invoiceId,
                        installmentNo: index + 1,
                        amount,
                        currency: invoice.currency,
                        legalEntityId: invoice.legalEntityId,
                        customerPartyId: invoice.customerPartyId,
                        dueDate: plan.dueDate,
                        note: `Hóa đơn ${invoice.invoiceNoInternal} - đợt ${index + 1}`,
                        actorId: actor.userId,
                        effectiveAt: issuedAt,
                    })
                }
            }

            // A SINGLE order is done once its invoice is out; a LOT order stays open for
            // further draws and closes on its own balance (GĐ 5).
            if (invoice.salesOrderId && !invoice.withdrawalRequestId) {
                await tx.salesOrder.updateMany({
                    where: { id: invoice.salesOrderId, status: SalesOrderStatus.AWAITING_INVOICE },
                    data: { status: SalesOrderStatus.COMPLETED, version: { increment: 1 } },
                })
            }

            await this.events.record(tx, {
                entityType: 'SALES_INVOICE',
                entityId: invoiceId,
                eventType,
                toStatus: SalesInvoiceStatus.ISSUED,
                actorId: actor.userId,
                metadata: { misaInvoiceNo: misaResult.invoiceNo ?? null },
            })

            const docNo = invoice.salesOrder?.orderNo ?? invoice.withdrawalRequest?.requestNo ?? ''
            const owners = [
                invoice.salesOrder?.createdById,
                invoice.salesOrder?.submittedById,
                invoice.withdrawalRequest?.createdById,
                invoice.withdrawalRequest?.submittedById,
            ].filter((value): value is string => !!value)
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.INVOICE_ISSUED,
                    aggregateType: 'SALES_INVOICE',
                    aggregateId: invoiceId,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.INVOICE_ISSUED}:${invoiceId}`,
                    payload: {
                        entityType: 'SALES_INVOICE',
                        entityId: invoiceId,
                        resolvedActions: ['RETRY_SALES_INVOICE'],
                        workItemSourceType: 'SALES_INVOICE',
                        workItemSourceId: invoiceId,
                        invoiceNo: misaResult.invoiceNo ?? invoice.invoiceNoInternal,
                        orderNo: docNo,
                        customerName: invoice.buyerName,
                        grandTotal: invoice.grandTotal.toString(),
                        recipientUserIds: owners,
                        recipientPermissionCodes: [PERMISSIONS.sales.receivableAllocate],
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
        })
        return this.detail(invoiceId)
    }

    private async markFailed(
        invoiceId: string,
        errorCode: string | null | undefined,
        errorMessage: string | null | undefined,
        actor: ScopedActor,
    ) {
        await this.prisma.$transaction(async (tx) => {
            const invoice = await tx.salesInvoice.findUniqueOrThrow({
                where: { id: invoiceId },
                select: { invoiceNoInternal: true, version: true, buyerName: true },
            })
            await tx.salesInvoice.update({
                where: { id: invoiceId, status: SalesInvoiceStatus.PENDING_ISSUE },
                data: { status: SalesInvoiceStatus.ISSUE_FAILED, version: { increment: 1 } },
            })
            await this.events.record(tx, {
                entityType: 'SALES_INVOICE',
                entityId: invoiceId,
                eventType: 'ISSUE_FAILED',
                toStatus: SalesInvoiceStatus.ISSUE_FAILED,
                actorId: actor.userId,
                reason: errorMessage ?? errorCode ?? null,
            })
            const attempt = await tx.salesInvoiceIssuance.count({
                where: { salesInvoiceId: invoiceId, action: 'PUBLISH' },
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.INVOICE_ISSUE_FAILED,
                    aggregateType: 'SALES_INVOICE',
                    aggregateId: invoiceId,
                    // A new attempt must raise a fresh task, so the key carries the attempt.
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.INVOICE_ISSUE_FAILED}:${invoiceId}:attempt${attempt}`,
                    payload: {
                        entityType: 'SALES_INVOICE',
                        entityId: invoiceId,
                        workItemSourceType: 'SALES_INVOICE',
                        workItemSourceId: invoiceId,
                        actionRequired: true,
                        sourceVersion: attempt,
                        invoiceNo: invoice.invoiceNoInternal,
                        customerName: invoice.buyerName,
                        errorMessage: errorMessage ?? errorCode ?? 'Lỗi không xác định',
                        recipientPermissionCodes: [PERMISSIONS.sales.invoiceIssue],
                    },
                },
                tx,
            )
        })
    }

    /**
     * Bỏ một hóa đơn CHƯA phát hành (nháp, chờ phát hành, phát hành lỗi). Hóa đơn đã phát hành
     * không hủy được nữa — xử lý bằng điều chỉnh / thay thế. Chứng từ nguồn quay lại chờ xuất HĐ.
     */
    async cancel(invoiceId: string, dto: CancelSalesInvoiceDto, actor: ScopedActor) {
        const reason = dto.reason?.trim()
        if (!reason) {
            throw new BadRequestException({
                code: 'CANCEL_REASON_REQUIRED',
                message: 'Hủy hóa đơn bắt buộc nhập lý do.',
            })
        }
        const invoice = await this.prisma.salesInvoice.findUnique({ where: { id: invoiceId } })
        if (!invoice) throw new NotFoundException('SALES_INVOICE_NOT_FOUND')
        if (invoice.status === SalesInvoiceStatus.CANCELLED) return this.detail(invoiceId)
        // Từ 01/6/2025 (NĐ 70/2025, giữ ở NĐ 254/2026) không còn hủy hóa đơn đã phát hành vì sai
        // sót: chỉ điều chỉnh, thay thế, hoặc (sai tên/địa chỉ) báo người mua + Mẫu 04/SS-HĐĐT.
        // "Hủy" ở đây chỉ còn là bỏ bản nháp / bản phát hành chưa thành công.
        if (invoice.status === SalesInvoiceStatus.ISSUED || invoice.status === SalesInvoiceStatus.REPLACED) {
            throw new BadRequestException({
                code: 'SALES_ISSUED_INVOICE_NOT_CANCELLABLE',
                message:
                    'Hóa đơn đã phát hành không được hủy (NĐ 70/2025, NĐ 254/2026). Sai số tiền, thuế, hàng hóa, MST thì lập hóa đơn điều chỉnh hoặc thay thế; chỉ sai tên/địa chỉ người mua thì báo người mua và gửi Mẫu 04/SS-HĐĐT trên meInvoice.',
            })
        }

        if (invoice.status === SalesInvoiceStatus.PENDING_ISSUE) throw new ConflictException('Đang phát hành, chưa thể hủy hóa đơn.')
        if (invoice.status === SalesInvoiceStatus.ISSUE_FAILED) {
            const attempts = await this.prisma.salesInvoiceIssuance.findMany({
                where: { salesInvoiceId: invoiceId, action: 'PUBLISH' }, select: { status: true, errorCode: true, httpStatus: true },
            })
            if (attempts.some(unresolvedPublish)) throw new ConflictException('Chưa xác định kết quả trên MISA. Kiểm tra lại trước khi hủy.')
        }
        // Kiểm trước khi gọi MISA hủy — hủy bên MISA rồi mới phát hiện thì không quay lại được.
        const liveCorrection = await this.prisma.salesInvoice.findFirst({
            where: { originalInvoiceId: invoiceId, status: { not: SalesInvoiceStatus.CANCELLED } },
            select: { invoiceNoInternal: true },
        })
        if (liveCorrection) {
            throw new BadRequestException({
                code: 'SALES_INVOICE_HAS_CORRECTION',
                message: `Hóa đơn đang có hóa đơn điều chỉnh ${liveCorrection.invoiceNoInternal} — hủy hóa đơn điều chỉnh trước.`,
            })
        }
        // Hủy mà vẫn để tiền khách nằm trên khoản phải thu đã bị hủy thì số tiền đó bị treo,
        // không phân bổ lại được. Bắt đảo ghi nhận khoản thu trước (tiền về chưa phân bổ).
        const paidAllocations = await this.prisma.receivableAllocation.count({
            where: { status: 'ACTIVE', openItem: { salesInvoiceId: invoiceId } },
        })
        if (paidAllocations) {
            throw new BadRequestException({
                code: 'SALES_INVOICE_HAS_RECEIPTS',
                message: 'Hóa đơn đã có tiền khách thanh toán phân bổ vào. Đảo ghi nhận các khoản thu đó ở màn công nợ trước rồi mới hủy.',
            })
        }

        await this.prisma.$transaction(async (tx) => {
            await tx.salesInvoice.update({
                where: { id: invoiceId, version: invoice.version, status: invoice.status },
                data: {
                    status: SalesInvoiceStatus.CANCELLED,
                    cancelledAt: new Date(),
                    cancelledById: actor.userId,
                    cancelReason: reason,
                    version: { increment: 1 },
                },
            })
            // The debt disappears with the document; the ledger keeps its history.
            await this.accountingInventory.reverseInvoicePosting(tx, {
                sourceType: 'SALES_INVOICE',
                sourceId: invoiceId,
                actorId: actor.userId,
            })
            const openItems = await tx.receivableOpenItem.findMany({
                where: { salesInvoiceId: invoiceId },
                orderBy: { installmentNo: 'asc' },
            })
            for (const openItem of openItems) {
                if (openItem.status === 'VOIDED') continue
                await tx.receivableLedgerEntry.create({
                    data: {
                        openItemId: openItem.id,
                        type: 'CREDIT_NOTE',
                        amountDelta: openItem.outstandingAmount.negated(),
                        idempotencyKey: `receivable-invoice-cancel:${invoiceId}:${openItem.installmentNo}`,
                        effectiveAt: new Date(),
                    },
                })
                await tx.receivableOpenItem.update({
                    where: { id: openItem.id },
                    data: { outstandingAmount: 0, status: 'VOIDED', version: { increment: 1 } },
                })
            }
            if (
                invoice.documentType === SalesInvoiceDocumentType.ADJUSTMENT ||
                invoice.documentType === SalesInvoiceDocumentType.REPLACEMENT
            ) {
                // Chỉ có thể là nháp / phát hành lỗi: hóa đơn cũ vẫn còn hiệu lực, đơn không đổi.
                if (invoice.salesOrderAdjustmentId) {
                    await this.syncAdjustmentInvoiceState(tx, invoice.salesOrderAdjustmentId)
                }
            } else if (invoice.salesOrderId) {
                // The order is billable again.
                await tx.salesOrder.updateMany({
                    where: { id: invoice.salesOrderId, status: SalesOrderStatus.COMPLETED },
                    data: { status: SalesOrderStatus.AWAITING_INVOICE, version: { increment: 1 } },
                })
            }
            await this.events.record(tx, {
                entityType: 'SALES_INVOICE',
                entityId: invoiceId,
                eventType: 'CANCEL',
                fromStatus: invoice.status,
                toStatus: SalesInvoiceStatus.CANCELLED,
                actorId: actor.userId,
                reason,
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.INVOICE_CANCELLED,
                    aggregateType: 'SALES_INVOICE',
                    aggregateId: invoiceId,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.INVOICE_CANCELLED}:${invoiceId}`,
                    payload: {
                        entityType: 'SALES_INVOICE',
                        entityId: invoiceId,
                        invoiceNo: invoice.misaInvoiceNo ?? invoice.invoiceNoInternal,
                        customerName: invoice.buyerName,
                        reasonSummary: reason,
                        recipientPermissionCodes: [
                            PERMISSIONS.sales.invoiceIssue,
                            PERMISSIONS.sales.receivableAllocate,
                        ],
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
        })
        return this.detail(invoiceId)
    }

    async list(query: ListSalesInvoicesQueryDto) {
        const page = Math.max(query.page ?? 1, 1)
        const limit = Math.min(Math.max(query.limit ?? 20, 1), 100)
        const selectedStatus = query.status as SalesInvoiceStatus | undefined
        // Nháp bị bỏ trước khi gọi MISA vẫn giữ trong audit, nhưng không phải là
        // hóa đơn hủy theo nghĩa nghiệp vụ. Không để chúng làm danh sách và số
        // đếm xuất hiện một hóa đơn thứ hai giống hệt hóa đơn đã phát hành.
        const visibility: Prisma.SalesInvoiceWhereInput =
            selectedStatus === SalesInvoiceStatus.CANCELLED
                ? {
                      status: SalesInvoiceStatus.CANCELLED,
                      issuedAt: { not: null },
                  }
                : selectedStatus === SalesInvoiceStatus.ISSUED
                  ? // Hóa đơn bị thay thế vẫn là hóa đơn đã phát hành; danh sách gắn nhãn riêng.
                    { status: { in: [SalesInvoiceStatus.ISSUED, SalesInvoiceStatus.REPLACED] } }
                  : selectedStatus
                  ? { status: selectedStatus }
                  : {
                        NOT: {
                            status: SalesInvoiceStatus.CANCELLED,
                            issuedAt: null,
                        },
                    }
        const where: Prisma.SalesInvoiceWhereInput = {
            ...visibility,
            AND: invoiceColumnWhere(query),
            customerPartyId: query.customerPartyId ?? undefined,
            accountantEmployeeId: query.accountantEmployeeId ?? undefined,
            salesOrderId: query.salesOrderId ?? undefined,
            withdrawalRequestId: query.withdrawalRequestId ?? undefined,
        }
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.salesInvoice.findMany({
                where,
                include: {
                    customer: { select: { id: true, code: true, name: true } },
                    accountantEmployee: { select: { id: true, code: true, fullName: true } },
                    salesOrder: { select: { id: true, orderNo: true, orderDate: true } },
                    withdrawalRequest: {
                        select: {
                            id: true,
                            requestNo: true,
                            salesOrder: { select: { id: true, orderNo: true, orderDate: true } },
                        },
                    },
                    cqt: { select: { id: true, match: true, attention: true, status: true, cqtCode: true } },
                    lines: {
                        orderBy: { lineNo: 'asc' },
                        // qty/unitPrice để danh sách hiện được cột số lượng và đơn giá
                        // mà không phải mở từng hóa đơn.
                        select: {
                            description: true,
                            qty: true,
                            unitPrice: true,
                            discountAmount: true,
                            taxRate: true,
                            taxRateName: true,
                            netAmount: true,
                            taxAmount: true,
                            lineTotal: true,
                            product: { select: { code: true, name: true } },
                        },
                    },
                },
                orderBy: [{ invoiceDate: 'desc' }, { createdAt: 'desc' }],
                skip: (page - 1) * limit,
                take: limit,
            }),
            this.prisma.salesInvoice.count({ where }),
        ])
        return { items: rows, total, page, limit }
    }

    /**
     * Documents that accounting may turn into a first/original invoice. They are deliberately
     * separate from SalesInvoice rows because no invoice record exists yet for this tab.
     */
    async listUnissued(query: ListUnissuedSalesInvoicesQueryDto) {
        const page = Math.max(query.page ?? 1, 1)
        const limit = Math.min(Math.max(query.limit ?? 20, 1), 100)
        // Dùng cùng mức thuế mặc định với bước preview/createDraft để danh sách
        // "Chưa xuất HĐ" không hiển thị tổng khác với số sắp phát hành.
        const fallbackVat = await this.defaultVat(this.prisma)
        const customerWhere = {
            id: query.customerPartyId ?? undefined,
            accountingOwnerEmpId: query.accountantEmployeeId ?? undefined,
        }
        const liveOriginal = {
            none: {
                documentType: SalesInvoiceDocumentType.ORIGINAL,
                status: { not: SalesInvoiceStatus.CANCELLED },
            },
        }
        const [orders, withdrawals] = await this.prisma.$transaction([
            this.prisma.salesOrder.findMany({
                where: {
                    customer: customerWhere,
                    invoices: liveOriginal,
                    OR: [
                        {
                            kind: SalesOrderKind.SINGLE,
                            approvedAt: { not: null },
                            status: {
                                in: [
                                    SalesOrderStatus.RESERVED,
                                    SalesOrderStatus.WAREHOUSE_PROCESSING,
                                    SalesOrderStatus.PARTIALLY_DELIVERED,
                                    SalesOrderStatus.DELIVERED,
                                    SalesOrderStatus.AWAITING_RECONCILIATION,
                                    SalesOrderStatus.AWAITING_INVOICE,
                                ],
                            },
                        },
                        {
                            kind: SalesOrderKind.LOT,
                            lotInvoiceMode: SalesLotInvoiceMode.ON_CONFIRMATION,
                            status: { in: invoiceableLotStatuses },
                        },
                        {
                            kind: SalesOrderKind.DAY_TRADE,
                            approvedAt: { not: null },
                            status: { in: invoiceableLotStatuses },
                            purchaseOrders: {
                                some: {
                                    status: {
                                        in: [
                                            PurchaseOrderStatus.APPROVED,
                                            PurchaseOrderStatus.IN_PROGRESS,
                                            PurchaseOrderStatus.COMPLETED,
                                        ],
                                    },
                                },
                            },
                        },
                    ],
                },
                select: {
                    id: true,
                    orderNo: true,
                    orderDate: true,
                    kind: true,
                    customer: {
                        select: {
                            id: true,
                            code: true,
                            name: true,
                            accountingOwnerEmp: { select: { id: true, code: true, fullName: true } },
                        },
                    },
                    lines: {
                        select: {
                            orderedActualQty: true,
                            unitPrice: true,
                            discountAmount: true,
                            taxRate: true,
                            vatRate: VAT_RATE_SELECT,
                            product: { select: { code: true } },
                            purchaseAllocations: {
                                where: {
                                    purchaseOrderLine: {
                                        purchaseOrder: {
                                            status: {
                                                in: [
                                                    PurchaseOrderStatus.APPROVED,
                                                    PurchaseOrderStatus.IN_PROGRESS,
                                                    PurchaseOrderStatus.COMPLETED,
                                                ],
                                            },
                                        },
                                    },
                                },
                                select: {
                                    allocatedQty: true,
                                    purchaseOrderLine: {
                                        select: {
                                            orderedQty: true,
                                            unitPrice: true,
                                            supplierInvoiceLines: {
                                                where: { invoice: { status: SupplierInvoiceStatus.POSTED } },
                                                select: { actualQty: true },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                    purchaseOrders: {
                        where: {
                            status: {
                                in: [
                                    PurchaseOrderStatus.APPROVED,
                                    PurchaseOrderStatus.IN_PROGRESS,
                                    PurchaseOrderStatus.COMPLETED,
                                ],
                            },
                        },
                        select: {
                            supplierInvoices: {
                                where: { status: SupplierInvoiceStatus.POSTED },
                                select: { id: true },
                                take: 1,
                            },
                        },
                    },
                },
            }),
            this.prisma.salesLotWithdrawalRequest.findMany({
                where: {
                    status: {
                        in: [
                            SalesWithdrawalStatus.RESERVED,
                            SalesWithdrawalStatus.WAREHOUSE_PROCESSING,
                            SalesWithdrawalStatus.ISSUED,
                        ],
                    },
                    customer: customerWhere,
                    invoices: liveOriginal,
                },
                select: {
                    id: true,
                    requestNo: true,
                    requestDate: true,
                    customer: {
                        select: {
                            id: true,
                            code: true,
                            name: true,
                            accountingOwnerEmp: { select: { id: true, code: true, fullName: true } },
                        },
                    },
                    salesOrder: { select: { orderNo: true, orderDate: true } },
                    lines: {
                        select: {
                            requestedQty: true,
                            product: { select: { code: true } },
                            orderLine: {
                                select: {
                                    unitPrice: true,
                                    discountAmount: true,
                                    taxRate: true,
                                    vatRate: VAT_RATE_SELECT,
                                },
                            },
                        },
                    },
                },
            }),
        ])
        const items = [
            ...orders.filter((order) =>
                order.kind !== SalesOrderKind.DAY_TRADE ||
                order.lines.every((line) => {
                    const allocated = line.purchaseAllocations.reduce(
                        (sum, allocation) => sum.plus(allocation.allocatedQty),
                        new Prisma.Decimal(0),
                    )
                    return allocated.greaterThanOrEqualTo(line.orderedActualQty) &&
                        line.purchaseAllocations.every((allocation) =>
                            allocation.purchaseOrderLine.unitPrice?.greaterThan(0),
                        )
                }),
            ).map((order) => ({
                id: `order:${order.id}`,
                source: { salesOrderId: order.id },
                sourceNo: order.orderNo,
                sourceType:
                    order.kind === SalesOrderKind.LOT
                        ? 'LOT_ORDER'
                        : order.kind === SalesOrderKind.DAY_TRADE
                          ? 'DAY_TRADE'
                          : 'SALES_ORDER',
                sourceDate: order.orderDate,
                customer: order.customer,
                accountantEmployee: order.customer.accountingOwnerEmp,
                purchaseInvoiceWarning:
                    order.kind === SalesOrderKind.DAY_TRADE &&
                    order.lines.some((line) =>
                        line.purchaseAllocations.some((allocation) => {
                            const invoicedQty = allocation.purchaseOrderLine.supplierInvoiceLines.reduce(
                                (sum, invoiceLine) => sum.plus(invoiceLine.actualQty ?? 0),
                                new Prisma.Decimal(0),
                            )
                            return invoicedQty.lessThan(allocation.purchaseOrderLine.orderedQty)
                        }),
                    )
                        ? {
                              code: 'PURCHASE_INVOICE_PENDING',
                              message: 'Chưa có hóa đơn đầu vào; giá vốn và lãi hiện là tạm tính.',
                              costStatus: 'PROVISIONAL',
                          }
                        : undefined,
                ...this.summarizeUnissuedLines(order.lines.map((line) => ({
                    qty: line.orderedActualQty,
                    unitPrice: line.unitPrice,
                    discountAmount: line.discountAmount,
                    taxRate: line.taxRate,
                    vatRate: line.vatRate,
                    productCode: line.product.code,
                })), fallbackVat),
            })),
            ...withdrawals.map((request) => ({
                id: `withdrawal:${request.id}`,
                source: { withdrawalRequestId: request.id },
                sourceNo: request.salesOrder?.orderNo ?? request.requestNo,
                sourceType: 'WITHDRAWAL',
                sourceDate: request.salesOrder?.orderDate ?? request.requestDate,
                customer: request.customer,
                accountantEmployee: request.customer.accountingOwnerEmp,
                ...this.summarizeUnissuedLines(request.lines.flatMap((line) => line.orderLine ? [{
                    qty: line.requestedQty,
                    unitPrice: line.orderLine.unitPrice,
                    discountAmount: line.orderLine.discountAmount,
                    taxRate: line.orderLine.taxRate,
                    vatRate: line.orderLine.vatRate,
                    productCode: line.product.code,
                }] : []), fallbackVat),
            })),
        ].sort((a, b) => b.sourceDate.getTime() - a.sourceDate.getTime())

        // Cảnh báo thuần hiển thị cho kế toán ngay trên danh sách, không chặn gì. Bán rồi
        // thì luật buộc phải xuất hóa đơn; chốt chặn tín dụng thuộc về bước duyệt đơn.
        const filteredItems = filterUnissuedInvoices(items, query)
        const pageItems = filteredItems.slice((page - 1) * limit, page * limit)
        const itemsWithCreditWarnings = await Promise.all(
            pageItems.map(async (item) => {
                const assessment = await this.invoiceCreditAssessment({
                    id: `unissued:${item.id}`,
                    customerPartyId: item.customer.id,
                    documentType: SalesInvoiceDocumentType.ORIGINAL,
                    grandTotal: new Prisma.Decimal(item.estimatedGrandTotal),
                })
                if (!assessment?.riskCodes.length) return item
                return {
                    ...item,
                    creditWarning: {
                        riskCodes: assessment.riskCodes,
                        overdueAmount: assessment.overdueAmount,
                        exceededBy: assessment.exceededBy,
                        actualDebtAfter: assessment.actualDebtAfter,
                        creditLimit: assessment.creditLimit,
                    },
                }
            }),
        )
        return { items: itemsWithCreditWarnings, total: filteredItems.length, page, limit }
    }

    private async accountingChangeAudience(tx: Prisma.TransactionClient, id: string) {
        const orderInclude = { lines: { select: { issueWarehouseId: true, receivingWarehouseId: true } }, salesOwner: { select: { userId: true } } } as const
        const invoice = await tx.salesInvoice.findUniqueOrThrow({ where: { id }, include: {
            salesOrder: { include: orderInclude },
            withdrawalRequest: { include: { lines: { select: { warehouseId: true } }, salesOrder: { include: orderInclude } } },
            lines: { select: { deliveryLine: { select: { delivery: { select: { warehouseId: true } } } } } },
        } })
        const order = invoice.salesOrder ?? invoice.withdrawalRequest?.salesOrder
        // The assigned salesperson may differ from the accountant who entered the order.
        const owners = order?.salesOwner?.userId ? [order.salesOwner.userId] : [order?.createdById, order?.submittedById, invoice.withdrawalRequest?.createdById, invoice.withdrawalRequest?.submittedById].filter((value): value is string => !!value)
        const warehouses = [...new Set([
            ...(order?.lines ?? []).flatMap(line => [line.issueWarehouseId, line.receivingWarehouseId]),
            ...(invoice.withdrawalRequest?.lines ?? []).map(line => line.warehouseId),
            ...invoice.lines.map(line => line.deliveryLine?.delivery.warehouseId),
        ].filter((value): value is string => !!value))]
        const scope = new SalesWarehouseScopeService(this.prisma)
        const warehouseUsers = (await Promise.all(warehouses.map(warehouse => scope.usersForWarehouse(warehouse, [PERMISSIONS.sales.deliveryConfirm, PERMISSIONS.operations.warehouseManage])))).flat()
        return { invoice, owners, warehouseUsers, userIds: [...new Set([...owners, ...warehouseUsers])] }
    }

    private async accountingChangeHistory(tx: Pick<Prisma.TransactionClient, 'salesWorkflowEvent'>, id: string) {
        const history = await tx.salesWorkflowEvent.findMany({ where: {
            entityType: 'SALES_INVOICE', entityId: id,
            eventType: { in: ['ACCOUNTING_EDITED', 'ACCOUNTING_CONFIRMED', 'ACCOUNTING_REJECTED'] },
        }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] })
        const change = history.find(event => event.eventType === 'ACCOUNTING_EDITED')
        if (!change) return null
        const decision = history.filter(event => event.eventType !== 'ACCOUNTING_EDITED' && (event.metadata as any)?.changeId === change.id).at(-1)
        return { id: change.id, reason: change.reason, actorId: change.actorId, occurredAt: change.occurredAt,
            ...(change.metadata as Prisma.JsonObject),
            status: decision?.eventType === 'ACCOUNTING_REJECTED' ? 'REJECTED' : decision ? 'CONFIRMED' : 'PENDING',
            decisionId: decision?.id ?? null, decisionReason: decision?.reason ?? null, history,
        }
    }

    async accountingChange(id: string, actor: ScopedActor) {
        return this.prisma.$transaction(async tx => {
            const audience = await this.accountingChangeAudience(tx, id)
            const manager = actor.permissions?.some(permission => [PERMISSIONS.sales.approveOrder, 'system.rbac.admin'].includes(permission)) ?? false
            const accountant = actor.permissions?.some(permission => permission === PERMISSIONS.sales.invoiceView || permission === PERMISSIONS.sales.invoiceIssue) ?? false
            const owner = !!actor.userId && audience.owners.includes(actor.userId)
            const warehouse = !!actor.userId && audience.warehouseUsers.includes(actor.userId)
            if (!manager && !accountant && !owner && !warehouse) throw new ForbiddenException('Bạn không phụ trách chứng từ này.')
            const change = await this.accountingChangeHistory(tx, id)
            return { invoiceId: id, invoiceNo: audience.invoice.misaInvoiceNo ?? audience.invoice.invoiceNoInternal,
                invoiceStatus: audience.invoice.status, sourceNo: audience.invoice.salesOrder?.orderNo ?? audience.invoice.withdrawalRequest?.requestNo,
                canConfirm: manager || owner, canReject: manager, change }
        })
    }

    async reviewAccountingChange(id: string, dto: ReviewInvoiceChangeDto, actor: ScopedActor) {
        await this.prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`invoice-review:${id}`}))`
            const audience = await this.accountingChangeAudience(tx, id)
            const manager = actor.permissions?.some(permission => [PERMISSIONS.sales.approveOrder, 'system.rbac.admin'].includes(permission)) ?? false
            const owner = !!actor.userId && audience.owners.includes(actor.userId)
            if (!actor.userId || (!manager && !owner) || (dto.decision === 'REJECTED' && !manager)) throw new ForbiddenException('Bạn không có quyền xác nhận/từ chối thay đổi này.')
            const change = await this.accountingChangeHistory(tx, id)
            if (!change || change.id !== dto.changeId || change.decisionId !== (dto.previousDecisionId ?? null)) throw new ConflictException('Trạng thái xác nhận đã thay đổi. Tải lại để kiểm tra.')
            if (audience.invoice.status === SalesInvoiceStatus.CANCELLED) throw new BadRequestException('Hóa đơn đã hủy; không xác nhận thay đổi.')
            if (change.status === 'REJECTED' || (change.status === 'CONFIRMED' && dto.decision === 'CONFIRMED')) throw new ConflictException('Thay đổi này đã được xử lý.')
            if (dto.decision === 'REJECTED' && !dto.reason?.trim()) throw new BadRequestException('Nhập lý do từ chối xác nhận.')
            const decision = await tx.salesWorkflowEvent.create({ data: {
                entityType: 'SALES_INVOICE', entityId: id, eventType: dto.decision === 'REJECTED' ? 'ACCOUNTING_REJECTED' : 'ACCOUNTING_CONFIRMED',
                actorId: actor.userId, reason: dto.reason?.trim() ?? null, metadata: { changeId: change.id },
            } })
            await this.notificationOutbox.emit({ eventType: 'sales.invoice.accounting_reviewed', aggregateType: 'SALES_INVOICE', aggregateId: id,
                dedupeKey: `invoice-accounting-review:${decision.id}`, payload: {
                    entityType: 'SALES_INVOICE', entityId: id, changeId: change.id,
                    invoiceNo: audience.invoice.misaInvoiceNo ?? audience.invoice.invoiceNoInternal,
                    reasonSummary: dto.reason?.trim() ?? 'Đã xác nhận lại thông tin',
                    decisionLabel: dto.decision === 'REJECTED' ? 'Từ chối xác nhận' : 'Đã xác nhận',
                    // Kết quả xác nhận chỉ cần báo kế toán đã sửa hóa đơn; Sale và quản lý là người bấm.
                    recipientUserIds: audience.invoice.createdById ? [audience.invoice.createdById] : [],
                    excludeUserIds: [actor.userId],
                } }, tx)
        })
        return this.accountingChange(id, actor)
    }

    async detail(id: string) {
        const invoice = await this.prisma.salesInvoice.findUnique({
            where: { id },
            include: detailInclude,
        })
        if (!invoice) throw new NotFoundException('SALES_INVOICE_NOT_FOUND')
        // Đã đồng bộ hóa đơn đầu ra tới đâu: chưa có bản CQT mà đã quá mốc này thì là đáng ngờ.
        const cqtSync = await this.prisma.inputInvoiceConnection.findFirst({
            where: { legalEntityId: invoice.legalEntityId, active: true, environment: 'PRODUCTION', fromDate: { lte: invoice.invoiceDate.toISOString().slice(0, 10) } },
            orderBy: { lastOutSync: { sort: 'desc', nulls: 'last' } },
            select: { lastOutSync: true },
        })
        return {
            ...invoice,
            cqtSyncedAt: invoice.misaEnvironment === 'PRODUCTION' && invoice.misaMock === false ? cqtSync?.lastOutSync ?? null : null,
            accountingChange: await this.accountingChangeHistory(this.prisma, id),
            correction: await this.correctionOptions(invoice),
        }
    }

    /**
     * Những gì menu "Xử lý hóa đơn" cần: được lập điều chỉnh / thay thế không, vì sao không,
     * và số liệu hiện tại theo từng dòng đơn để form chép sẵn như meInvoice.
     */
    private async correctionOptions(invoice: {
        id: string
        status: SalesInvoiceStatus
        documentType: SalesInvoiceDocumentType
        salesOrderId: string | null
        withdrawalRequestId: string | null
        corrections: Array<{ documentType: SalesInvoiceDocumentType; status: SalesInvoiceStatus; invoiceNoInternal: string }>
    }) {
        if (invoice.status !== SalesInvoiceStatus.ISSUED || invoice.documentType === SalesInvoiceDocumentType.ADJUSTMENT) {
            return null
        }
        const live = invoice.corrections.filter((row) => row.status !== SalesInvoiceStatus.CANCELLED)
        const pending = live.find((row) => row.status !== SalesInvoiceStatus.ISSUED)
        const adjusted = live.some((row) => row.documentType === SalesInvoiceDocumentType.ADJUSTMENT)
        const orderId = invoice.salesOrderId
        const pendingRequest = orderId
            ? await this.prisma.salesOrderAdjustment.findFirst({
                  where: { salesOrderId: orderId, status: 'PENDING' },
                  select: { id: true, adjustmentNo: true, reason: true },
              })
            : null
        const blocked = pending
            ? `Đang có hóa đơn ${pending.invoiceNoInternal} chưa phát hành — phát hành hoặc hủy nó trước.`
            : pendingRequest
              ? `Đơn đang có phiếu điều chỉnh ${pendingRequest.adjustmentNo} chờ duyệt.`
              : null
        let basis: Array<{
            salesOrderLineId: string
            lineNo: number
            productCode: string | null
            description: string
            uom: string
            invoicedQty: string
            unitPrice: string
            transportFeeUnitPrice: string
            discountUnit: string
        }> = []
        if (!blocked) {
            // Chỉ để dựng form: lỗi ở đây không được làm hỏng màn chi tiết hóa đơn.
            const found = await this.correctionSource(
                this.prisma,
                invoice.id,
                adjusted || invoice.documentType === SalesInvoiceDocumentType.ORIGINAL ? 'ADJUSTMENT' : 'REPLACEMENT',
            ).catch(() => null)
            if (!found) return null
            const { invoicedQty } = found
            const orderLines = await this.prisma.salesOrderLine.findMany({
                where: { id: { in: [...invoicedQty.keys()] } },
                orderBy: { lineNo: 'asc' },
                select: {
                    id: true,
                    lineNo: true,
                    unitPrice: true,
                    transportFeeUnitPrice: true,
                    discountAmount: true,
                    product: { select: { code: true, name: true, uom: true } },
                },
            })
            basis = orderLines.map((line) => ({
                salesOrderLineId: line.id,
                lineNo: line.lineNo,
                productCode: line.product.code,
                description: line.product.name,
                uom: line.product.uom,
                invoicedQty: invoicedQty.get(line.id)!.toString(),
                unitPrice: line.unitPrice.toString(),
                transportFeeUnitPrice: (line.transportFeeUnitPrice ?? 0).toString(),
                discountUnit: line.discountAmount.toString(),
            }))
        }
        return {
            blockedReason: blocked,
            pendingRequest,
            canAdjust: !blocked && invoice.documentType === SalesInvoiceDocumentType.ORIGINAL,
            canReplace: !blocked && !adjusted,
            /** Đổi tiền / lượng chỉ làm được với hóa đơn theo đơn (không theo phiếu rút lô). */
            canChangeAmounts: !blocked && !!orderId && !invoice.withdrawalRequestId,
            adjustReason: invoice.documentType === SalesInvoiceDocumentType.REPLACEMENT
                ? 'Hóa đơn thay thế: sai tiếp thì lập thay thế tiếp.'
                : null,
            replaceReason: adjusted ? 'Hóa đơn đã điều chỉnh: lần sau tiếp tục điều chỉnh.' : null,
            lines: basis,
        }
    }
}

export function unresolvedPublish(log: { status: string; errorCode: string | null; httpStatus: number | null }) {
    if (log.status !== 'FAILED' || !log.errorCode) return true
    if (['MISA_PROVIDER_CHANGED', 'MISA_ADJUSTMENT_NOT_VERIFIED'].includes(log.errorCode)) return false
    return !log.httpStatus || log.httpStatus >= 500 || log.errorCode.startsWith('HTTP_') ||
        ['MISA_NO_INVOICE_NUMBER', 'MISA_NOT_PUBLISHED', 'MISA_STILL_PROCESSING', 'InvoiceDuplicated',
            'DuplicateInvoiceRefID', 'HasReplacementInvoice'].includes(log.errorCode)
}
