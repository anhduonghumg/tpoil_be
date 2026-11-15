import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
    PayableEntryType,
    PayableOpenItemStatus,
    PaymentFundingSource,
    PaymentPlanLineStatus,
    PaymentPlanMethod,
    PaymentPlanStatus,
    Prisma,
    PurchaseBizType,
    PurchaseOrderStatus,
    PurchaseOrderType,
    SupplierInvoiceStatus,
    TermPaymentRequestStatus,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { PURCHASE_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import {
    CreateCommercialPaymentRequestDto,
    PaymentRequestDecisionDto,
    RecordCommercialPaymentDto,
} from './dto/commercial-payment.dto'
import { PaymentPlansService } from './payment-plans.service'
import { applyOrderPrepayments, orderPayableAmount, reversePrepayment } from './order-prepayments'

/**
 * Payment requests shared by both commercial purchase types (LOT and SINGLE): order-based, they run
 * before the supplier invoice and prepayments are applied to invoice payables later (see
 * order-prepayments.ts). Legacy invoice-based requests keep working. TERM orders use their own flow.
 * Commercial vs TERM requests are told apart by `purchaseOrder.bizType`, not by the invoice link.
 */
@Injectable()
export class CommercialPaymentsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly notificationOutbox: NotificationOutboxService,
        private readonly paymentPlans: PaymentPlansService,
    ) {}

    /** Notifications deep-link differently for lot and retail purchases. */
    private entityTypeOf(orderType: PurchaseOrderType) {
        return orderType === PurchaseOrderType.LOT
            ? 'COMMERCIAL_PURCHASE'
            : 'COMMERCIAL_PURCHASE_RETAIL'
    }

    async listPaymentRequests() {
        const requests = await this.prisma.purchaseTermPaymentRequest.findMany({
            where: {
                purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL },
            },
            orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
            include: {
                purchaseOrder: {
                    select: {
                        id: true,
                        orderNo: true,
                        orderType: true,
                        supplier: { select: { code: true, name: true } },
                        lines: { select: { orderedQty: true } },
                    },
                },
                supplierInvoice: {
                    select: {
                        id: true,
                        invoiceNo: true,
                        invoiceDate: true,
                        lines: { select: { actualQty: true } },
                    },
                },
                payments: {
                    orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
                    include: {
                        sourceBankAccount: {
                            select: { id: true, bankCode: true, bankName: true, accountNo: true },
                        },
                    },
                },
            },
        })

        return requests.map((request) => {
            const paidAmount = request.payments.reduce(
                (sum, payment) => sum.plus(payment.amountVnd),
                new Prisma.Decimal(0),
            )
            return {
                ...request,
                // Đề nghị theo hóa đơn lấy SL hóa đơn; đề nghị theo đơn (đơn lô) lấy SL đặt của đơn.
                quantity: request.supplierInvoice
                    ? request.supplierInvoice.lines.reduce(
                          (sum, line) => sum.plus(line.actualQty ?? 0),
                          new Prisma.Decimal(0),
                      )
                    : request.purchaseOrder.lines.reduce(
                          (sum, line) => sum.plus(line.orderedQty),
                          new Prisma.Decimal(0),
                      ),
                paidAmount,
                remainingAmount: request.amountVnd.minus(paidAmount),
            }
        })
    }

    async createPaymentRequest(purchaseOrderId: string, dto: CreateCommercialPaymentRequestDto) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: { id: purchaseOrderId, bizType: PurchaseBizType.COMMERCIAL },
            include: {
                supplier: {
                    select: {
                        name: true,
                        bankAccountNo: true,
                        bankAccounts: {
                            where: { isActive: true },
                            orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
                        },
                    },
                },
                supplierInvoices: {
                    include: { openItem: true, paymentRequests: true },
                },
                lines: { select: { orderedQty: true, unitPrice: true, discountAmount: true, taxRate: true } },
            },
        })
        if (!order) throw new NotFoundException('COMMERCIAL_PURCHASE_NOT_FOUND')

        const beneficiary = dto.beneficiaryBankAccountId
            ? order.supplier.bankAccounts.find((item) => item.id === dto.beneficiaryBankAccountId)
            : order.supplier.bankAccounts[0]
        // A payment request is an approval document, not a bank transfer. Suppliers
        // often provide their account later, so keep it optional here and require it
        // only when the payment is returned/re-submitted for bank execution.
        const beneficiaryAccountNo =
            dto.beneficiaryAccountNo?.trim() ||
            beneficiary?.accountNo ||
            order.supplier.bankAccountNo?.trim()
        const beneficiaryData = {
            beneficiaryBankAccountId: beneficiary?.id ?? null,
            beneficiaryAccountNo,
            beneficiaryAccountName: beneficiary?.accountName ?? order.supplier.name,
            beneficiaryBankName: beneficiary?.bankName ?? null,
        }

        // Đơn TM (lô và lẻ) đề nghị theo đơn, chạy trước hóa đơn. Chỉ còn đường theo hóa đơn khi
        // màn cũ của đơn lẻ gửi kèm supplierInvoiceId.
        if (order.orderType === PurchaseOrderType.LOT || !dto.supplierInvoiceId) {
            return this.createOrderPaymentRequest(order, dto, beneficiaryData)
        }

        const invoice = order.supplierInvoices.find((item) => item.id === dto.supplierInvoiceId)
        if (!invoice || invoice.status !== SupplierInvoiceStatus.POSTED || !invoice.openItem) {
            throw new BadRequestException('COMMERCIAL_PAYMENT_REQUEST_INVOICE_NOT_POSTED')
        }
        if (invoice.openItem.outstandingAmount.lessThanOrEqualTo(0)) {
            throw new BadRequestException('COMMERCIAL_PAYMENT_REQUEST_INVOICE_SETTLED')
        }
        const outstandingAmount = invoice.openItem.outstandingAmount

        const existing = invoice.paymentRequests.find(
            (item) => item.status !== TermPaymentRequestStatus.CANCELLED,
        )
        if (existing) return existing

        const data = {
            purchaseOrderId: order.id,
            supplierInvoiceId: invoice.id,
            requestNo: `${order.orderNo}-DNTT-${invoice.invoiceNo}`,
            requestDate: new Date(),
            supplierName: order.supplier.name,
            ...beneficiaryData,
            content: `Đề nghị thanh toán hóa đơn ${invoice.invoiceNo} của đơn ${order.orderNo}`,
            amountVnd: outstandingAmount,
            currency: invoice.currency,
            paymentDeadline: dto.paymentDeadline ? new Date(dto.paymentDeadline) : null,
            // Ngân hàng lập kế hoạch thanh toán trước, giám đốc duyệt đề nghị kèm kế hoạch.
            status: TermPaymentRequestStatus.PENDING_BANK_PLAN,
            note: dto.note?.trim() || null,
        }
        // Mỗi hóa đơn chỉ có một đề nghị. Đề nghị đã hủy thì mở lại chính nó với số liệu mới và bỏ kế
        // hoạch cũ, thay vì tạo bản ghi thứ hai.
        const cancelled = invoice.paymentRequests.find((item) => item.status === TermPaymentRequestStatus.CANCELLED)

        return this.prisma.$transaction(async (tx) => {
            if (cancelled) await tx.paymentRequestPlan.deleteMany({ where: { paymentRequestId: cancelled.id } })
            const request = cancelled
                ? await tx.purchaseTermPaymentRequest.update({
                      where: { id: cancelled.id },
                      data: {
                          ...data,
                          approvalNote: null,
                          approvedById: null,
                          approvedAt: null,
                          bankCheckedById: null,
                          bankCheckedAt: null,
                          bankCheckNote: null,
                          returnedReason: null,
                      },
                  })
                : await tx.purchaseTermPaymentRequest.create({ data })
            await this.paymentPlans.notifyRequestSent(tx, request.id, cancelled ? request.updatedAt.toISOString() : 'created')
            return request
        })
    }

    /**
     * Đơn TM (lô / lẻ): đề nghị thanh toán theo đơn, chạy riêng và đứng trước hóa đơn NCC. Lập được nhiều đợt;
     * tổng các đợt chưa hủy không vượt số phải trả (tổng đơn, hoặc tổng hóa đơn nếu hóa đơn lớn hơn).
     * Tiền chi xong tự trừ vào công nợ hóa đơn khi hóa đơn được ghi sổ.
     */
    private async createOrderPaymentRequest(
        order: {
            id: string
            orderNo: string
            status: PurchaseOrderStatus
            supplier: { name: string }
            lines: Parameters<typeof orderPayableAmount>[0]
        },
        dto: CreateCommercialPaymentRequestDto,
        beneficiaryData: {
            beneficiaryBankAccountId: string | null
            beneficiaryAccountNo: string | undefined
            beneficiaryAccountName: string
            beneficiaryBankName: string | null
        },
    ) {
        if (order.status === PurchaseOrderStatus.DRAFT || order.status === PurchaseOrderStatus.CANCELLED) {
            throw new BadRequestException({
                code: 'COMMERCIAL_PAYMENT_REQUEST_ORDER_NOT_APPROVED',
                message: 'Đơn chưa duyệt hoặc đã hủy nên chưa lập đề nghị thanh toán được.',
            })
        }
        return this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ap-order:${order.id}`}))`
            const [requests, invoices] = await Promise.all([
                tx.purchaseTermPaymentRequest.findMany({
                    where: { purchaseOrderId: order.id },
                    select: { status: true, amountVnd: true, supplierInvoiceId: true },
                }),
                tx.supplierInvoice.findMany({
                    where: { purchaseOrderId: order.id, status: SupplierInvoiceStatus.POSTED },
                    select: { totalAmount: true },
                }),
            ])
            const orderAmount = orderPayableAmount(order.lines)
            const invoicedAmount = invoices.reduce((sum, item) => sum.plus(item.totalAmount), new Prisma.Decimal(0))
            const payable = Prisma.Decimal.max(orderAmount, invoicedAmount)
            const requested = requests
                .filter((item) => item.status !== TermPaymentRequestStatus.CANCELLED)
                .reduce((sum, item) => sum.plus(item.amountVnd), new Prisma.Decimal(0))
            const available = payable.minus(requested)
            if (available.lessThanOrEqualTo(0)) {
                throw new BadRequestException({
                    code: 'COMMERCIAL_PAYMENT_REQUEST_ORDER_FULLY_REQUESTED',
                    message: 'Đơn đã đề nghị thanh toán đủ số tiền phải trả.',
                })
            }
            const amount = dto.amountVnd == null ? available : new Prisma.Decimal(dto.amountVnd).toDecimalPlaces(0)
            if (amount.greaterThan(available)) {
                throw new BadRequestException({
                    code: 'COMMERCIAL_PAYMENT_REQUEST_EXCEEDS_ORDER',
                    message: `Số tiền đề nghị vượt phần còn chưa đề nghị của đơn (${available.toNumber().toLocaleString('vi-VN')} đ).`,
                    availableAmount: available.toString(),
                })
            }
            const sequence = requests.filter((item) => !item.supplierInvoiceId).length + 1
            const request = await tx.purchaseTermPaymentRequest.create({
                data: {
                    purchaseOrderId: order.id,
                    supplierInvoiceId: null,
                    requestNo: `${order.orderNo}-DNTT-${String(sequence).padStart(2, '0')}`,
                    requestDate: new Date(),
                    supplierName: order.supplier.name,
                    ...beneficiaryData,
                    content: `Đề nghị thanh toán đơn ${order.orderNo}${sequence > 1 ? ` (đợt ${sequence})` : ''}`,
                    amountVnd: amount,
                    currency: 'VND',
                    paymentDeadline: dto.paymentDeadline ? new Date(dto.paymentDeadline) : null,
                    // Ngân hàng lập kế hoạch thanh toán trước, giám đốc duyệt đề nghị kèm kế hoạch.
                    status: TermPaymentRequestStatus.PENDING_BANK_PLAN,
                    note: dto.note?.trim() || null,
                },
            })
            await this.paymentPlans.notifyRequestSent(tx, request.id, 'created')
            return request
        })
    }

    async decidePaymentRequest(
        purchaseOrderId: string,
        requestId: string,
        approve: boolean,
        note: string | undefined,
        actorId?: string | null,
    ) {
        const request = await this.prisma.purchaseTermPaymentRequest.findFirst({
            where: { id: requestId, purchaseOrderId, purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL } },
        })
        if (!request) throw new NotFoundException('COMMERCIAL_PAYMENT_REQUEST_NOT_FOUND')
        // Giám đốc duyệt đề nghị kèm kế hoạch thanh toán của ngân hàng trong một lần.
        return this.paymentPlans.decide(request.id, approve, note, actorId)
    }

    async resubmitPaymentRequest(
        purchaseOrderId: string,
        requestId: string,
        dto: PaymentRequestDecisionDto,
    ) {
        const request = await this.prisma.purchaseTermPaymentRequest.findFirst({
            where: { id: requestId, purchaseOrderId, purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL } },
        })
        if (!request) throw new NotFoundException('COMMERCIAL_PAYMENT_REQUEST_NOT_FOUND')
        if (
            request.status !== TermPaymentRequestStatus.DIRECTOR_REJECTED &&
            request.status !== TermPaymentRequestStatus.BANK_RETURNED
        ) {
            throw new BadRequestException('COMMERCIAL_PAYMENT_REQUEST_NOT_RETURNED')
        }
        // Tài khoản người nhận giờ được chọn theo từng đợt khi ngân hàng lập kế hoạch, nên không còn
        // bắt buộc ở bước gửi lại.
        const beneficiaryAccountNo =
            dto.beneficiaryAccountNo?.trim() || request.beneficiaryAccountNo
        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.purchaseTermPaymentRequest.update({
                where: { id: request.id },
                data: {
                    // Gửi lại thì quay về ngân hàng: kế hoạch cũ (nếu có) được sửa rồi trình duyệt lại.
                    status: TermPaymentRequestStatus.PENDING_BANK_PLAN,
                    note: dto.note?.trim() || request.note,
                    beneficiaryAccountNo,
                    returnedReason: null,
                },
            })
            await this.paymentPlans.notifyRequestSent(tx, request.id, updated.updatedAt.toISOString())
            return updated
        })
    }

    async bankCheckPaymentRequest(
        requestId: string,
        verified: boolean,
        note: string | undefined,
        actorId?: string | null,
    ) {
        const request = await this.prisma.purchaseTermPaymentRequest.findFirst({
            where: { id: requestId, purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL } },
        })
        if (!request) throw new NotFoundException('COMMERCIAL_PAYMENT_REQUEST_NOT_FOUND')
        if (request.status !== TermPaymentRequestStatus.SUBMITTED)
            throw new BadRequestException('COMMERCIAL_PAYMENT_REQUEST_NOT_PENDING_BANK')
        const order = await this.prisma.purchaseOrder.findUnique({
            where: { id: request.purchaseOrderId },
            select: { orderNo: true, orderType: true, createdById: true },
        })
        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.purchaseTermPaymentRequest.update({
                where: { id: request.id },
                data: verified
                    ? {
                          status: TermPaymentRequestStatus.BANK_VERIFIED,
                          bankCheckedById: actorId ?? null,
                          bankCheckedAt: new Date(),
                          bankCheckNote: note?.trim() || null,
                      }
                    : {
                          status: TermPaymentRequestStatus.BANK_RETURNED,
                          returnedReason: note?.trim() || 'Ngân hàng yêu cầu mua hàng kiểm tra lại',
                      },
            })
            // Luồng kiểm tra hồ sơ cũ (trước bước kế hoạch thanh toán): chỉ báo khi trả lại mua hàng.
            if (verified) return updated
            const eventType = PURCHASE_NOTIFICATION_EVENTS.PAYMENT_BANK_RETURNED
            await this.notificationOutbox.emit(
                {
                    eventType,
                    aggregateType: 'COMMERCIAL_PURCHASE_PAYMENT',
                    aggregateId: request.id,
                    dedupeKey: `${eventType}:${request.id}:${updated.updatedAt.toISOString()}`,
                    payload: {
                        entityType: this.entityTypeOf(
                            order?.orderType ?? PurchaseOrderType.SINGLE,
                        ),
                        entityId: request.purchaseOrderId,
                        workItemSourceType: 'COMMERCIAL_PURCHASE_PAYMENT',
                        workItemSourceId: request.id,
                        orderNo: order?.orderNo ?? '',
                        requestNo: request.requestNo,
                        returnedReason: updated.returnedReason ?? '',
                        actionRequired: true,
                        resolvedActions: ['PROCESS_PURCHASE_PAYMENT'],
                        recipientUserIds: order?.createdById ? [order.createdById] : [],
                        excludeUserIds: actorId ? [actorId] : [],
                    },
                },
                tx,
            )
            return updated
        })
    }

    /**
     * `afterRecord` chạy trong cùng giao dịch ngay sau khi tạo lần chi — màn ngân hàng dùng để
     * ghi nhận chi từ dòng sao kê và ghép luôn, không để lại lần chi "mồ côi" nếu bước ghép lỗi.
     */
    async recordPayment(
        requestId: string,
        dto: RecordCommercialPaymentDto,
        actorId?: string | null,
        afterRecord?: (tx: Prisma.TransactionClient, payment: { id: string; amountVnd: Prisma.Decimal }) => Promise<void>,
    ) {
        return this.prisma.$transaction(async (tx) => {
            const initialRequest = await tx.purchaseTermPaymentRequest.findFirst({
                where: { id: requestId, purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL } },
                include: { supplierInvoice: { include: { openItem: true } } },
            })
            // Đề nghị theo đơn (đơn lô) không gắn hóa đơn: tiền chi nằm ở đơn, trừ vào công nợ hóa đơn sau.
            const orderLevel = !!initialRequest && !initialRequest.supplierInvoiceId
            if (!initialRequest || (!orderLevel && !initialRequest.supplierInvoice?.openItem)) {
                throw new NotFoundException('COMMERCIAL_PAYMENT_REQUEST_NOT_FOUND')
            }

            // Payments for the same invoice (or the same order, for order-based requests) must be
            // serialized so the payable balance cannot be settled twice by simultaneous payments.
            if (orderLevel) {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ap-order:${initialRequest.purchaseOrderId}`}))`
            } else {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ap:${initialRequest.supplierInvoice!.openItem!.id}`}))`
            }

            // Cùng khóa với lập / điều chỉnh kế hoạch: không chi khi kế hoạch đang được sửa.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payreq:${requestId}`}))`

            const request = await tx.purchaseTermPaymentRequest.findFirst({
                where: { id: requestId, purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL } },
                include: {
                    payments: true,
                    supplierInvoice: { include: { openItem: true } },
                    plan: { include: { lines: true } },
                },
            })
            if (!request || (!orderLevel && !request.supplierInvoice?.openItem))
                throw new NotFoundException('COMMERCIAL_PAYMENT_REQUEST_NOT_FOUND')
            if (
                request.status !== TermPaymentRequestStatus.APPROVED &&
                request.status !== TermPaymentRequestStatus.BANK_VERIFIED &&
                request.status !== TermPaymentRequestStatus.PARTIALLY_PAID
            )
                throw new BadRequestException('COMMERCIAL_PAYMENT_REQUEST_NOT_READY_TO_PAY')

            // Đề nghị có kế hoạch thì mỗi lần chi thuộc một đợt: đúng tài khoản, không vượt số còn lại
            // của đợt. Đề nghị cũ (đã qua kiểm tra trước khi có kế hoạch) chi tự do như trước.
            const planLine = request.plan
                ? request.plan.lines.find((line) => line.id === dto.planLineId)
                : null
            if (request.plan) {
                if (request.plan.status !== PaymentPlanStatus.APPROVED) {
                    throw new BadRequestException({
                        code: 'PAYMENT_PLAN_NOT_APPROVED',
                        message: 'Kế hoạch thanh toán chưa được duyệt.',
                    })
                }
                if (!planLine) {
                    throw new BadRequestException({
                        code: 'PAYMENT_PLAN_LINE_REQUIRED',
                        message: 'Cần chọn đợt thanh toán trong kế hoạch.',
                    })
                }
            }
            const linePaid = planLine
                ? request.payments
                      .filter((item) => item.planLineId === planLine.id)
                      .reduce((sum, item) => sum.plus(item.amountVnd), new Prisma.Decimal(0))
                : new Prisma.Decimal(0)
            if (planLine && new Prisma.Decimal(dto.amountVnd).greaterThan(planLine.amountVnd.minus(linePaid))) {
                throw new BadRequestException({
                    code: 'PAYMENT_AMOUNT_EXCEEDS_PLAN_LINE',
                    message: 'Số tiền chi vượt phần còn lại của đợt. Muốn chi khác kế hoạch thì điều chỉnh kế hoạch và duyệt lại.',
                })
            }
            if (planLine && dto.sourceBankAccountId && dto.sourceBankAccountId !== planLine.bankAccountId) {
                throw new BadRequestException({
                    code: 'PAYMENT_BANK_ACCOUNT_NOT_IN_PLAN',
                    message: 'Tài khoản chi khác với tài khoản của đợt. Muốn đổi thì điều chỉnh kế hoạch và duyệt lại.',
                })
            }
            const isPlannedDisbursement = planLine?.method === PaymentPlanMethod.DISBURSEMENT
            // Giải ngân theo kế hoạch về tài khoản công ty rồi mới chuyển đi, nên vẫn là tiền ra từ
            // tài khoản công ty và ghép sao kê như chuyển khoản.
            const fundingSource = !planLine && dto.fundingSource === 'DIRECT_DISBURSEMENT'
                ? PaymentFundingSource.DIRECT_DISBURSEMENT
                : PaymentFundingSource.OWN_BANK
            const source = fundingSource === PaymentFundingSource.OWN_BANK
                ? await tx.bankAccount.findFirst({
                    where: { id: planLine?.bankAccountId ?? dto.sourceBankAccountId, isActive: true },
                })
                : null
            if (fundingSource === PaymentFundingSource.OWN_BANK && !source) {
                throw new BadRequestException('SOURCE_BANK_ACCOUNT_INVALID')
            }
            if (
                fundingSource === PaymentFundingSource.DIRECT_DISBURSEMENT &&
                (!dto.lenderBankName?.trim() || !dto.disbursementNo?.trim() || !dto.proofFileUrl?.trim())
            ) {
                throw new BadRequestException('DIRECT_DISBURSEMENT_EVIDENCE_REQUIRED')
            }
            const paid = request.payments.reduce(
                (sum, item) => sum.plus(item.amountVnd),
                new Prisma.Decimal(0),
            )
            const remaining = request.amountVnd.minus(paid)
            const amount = new Prisma.Decimal(dto.amountVnd)
            if (amount.greaterThan(remaining))
                throw new BadRequestException('PAYMENT_AMOUNT_EXCEEDS_REMAINING')
            const openItem = orderLevel ? null : request.supplierInvoice!.openItem!
            if (openItem && amount.greaterThan(openItem.outstandingAmount)) {
                throw new BadRequestException('PAYMENT_AMOUNT_EXCEEDS_INVOICE_OUTSTANDING')
            }
            const paidAt = new Date(dto.paidAt)
            const payment = await tx.paymentRequestPayment.create({
                data: {
                    paymentRequestId: request.id,
                    fundingSource,
                    sourceBankAccountId: source?.id ?? null,
                    planLineId: planLine?.id ?? null,
                    lenderBankName: isPlannedDisbursement
                        ? planLine.lenderBankName
                        : fundingSource === PaymentFundingSource.DIRECT_DISBURSEMENT
                          ? dto.lenderBankName?.trim() || null
                          : null,
                    creditFacilityRef: isPlannedDisbursement
                        ? planLine.creditFacilityRef
                        : fundingSource === PaymentFundingSource.DIRECT_DISBURSEMENT
                          ? dto.creditFacilityRef?.trim() || null
                          : null,
                    disbursementNo: isPlannedDisbursement || fundingSource === PaymentFundingSource.DIRECT_DISBURSEMENT
                        ? dto.disbursementNo?.trim() || null
                        : null,
                    amountVnd: amount,
                    paidAt,
                    proofFileUrl: dto.proofFileUrl?.trim() || null,
                    proofFileName: dto.proofFileName?.trim() || null,
                    note: dto.note?.trim() || null,
                    createdById: actorId ?? null,
                },
            })
            if (planLine) {
                const nextLinePaid = linePaid.plus(amount)
                await tx.paymentRequestPlanLine.update({
                    where: { id: planLine.id },
                    data: {
                        status: nextLinePaid.greaterThanOrEqualTo(planLine.amountVnd)
                            ? PaymentPlanLineStatus.PAID
                            : PaymentPlanLineStatus.PARTIALLY_PAID,
                    },
                })
            }
            if (openItem) {
                const outstandingAmount = new Prisma.Decimal(openItem.outstandingAmount).minus(amount)
                await tx.payableLedgerEntry.create({
                    data: {
                        openItemId: openItem.id,
                        type: PayableEntryType.PAYMENT,
                        amountDelta: amount.negated(),
                        idempotencyKey: `commercial-payment:${payment.id}`,
                        effectiveAt: paidAt,
                    },
                })
                await tx.payableOpenItem.update({
                    where: { id: openItem.id },
                    data: {
                        outstandingAmount,
                        status: outstandingAmount.isZero()
                            ? PayableOpenItemStatus.SETTLED
                            : PayableOpenItemStatus.PARTIALLY_SETTLED,
                        version: { increment: 1 },
                    },
                })
            } else {
                // Chi trước theo đơn: trừ ngay vào hóa đơn đã ghi sổ còn nợ, phần dư chờ hóa đơn sau.
                await applyOrderPrepayments(tx, request.purchaseOrderId)
            }
            const nextPaid = paid.plus(amount)
            const updated = await tx.purchaseTermPaymentRequest.update({
                where: { id: request.id },
                data: {
                    status: nextPaid.greaterThanOrEqualTo(request.amountVnd)
                        ? TermPaymentRequestStatus.PAID
                        : TermPaymentRequestStatus.PARTIALLY_PAID,
                },
            })
            const order = await tx.purchaseOrder.findUnique({
                where: { id: request.purchaseOrderId },
                select: { orderNo: true, orderType: true, createdById: true },
            })
            const completed = updated.status === TermPaymentRequestStatus.PAID
            const eventType = completed
                ? PURCHASE_NOTIFICATION_EVENTS.PAYMENT_COMPLETED
                : PURCHASE_NOTIFICATION_EVENTS.PAYMENT_RECORDED
            await this.notificationOutbox.emit(
                {
                    eventType,
                    aggregateType: 'COMMERCIAL_PURCHASE_PAYMENT',
                    aggregateId: request.id,
                    dedupeKey: `${eventType}:${payment.id}`,
                    payload: {
                        entityType: this.entityTypeOf(
                            order?.orderType ?? PurchaseOrderType.SINGLE,
                        ),
                        entityId: request.purchaseOrderId,
                        workItemSourceType: 'COMMERCIAL_PURCHASE_PAYMENT',
                        workItemSourceId: request.id,
                        orderNo: order?.orderNo ?? '',
                        requestNo: request.requestNo,
                        amountText: `${Number(amount).toLocaleString('vi-VN')} đ`,
                        resolvedActions: completed ? ['PROCESS_PURCHASE_PAYMENT'] : [],
                        recipientUserIds: order?.createdById ? [order.createdById] : [],
                        excludeUserIds: actorId ? [actorId] : [],
                    },
                },
                tx,
            )
            if (afterRecord) await afterRecord(tx, payment)
            return updated
        })
    }

    /**
     * Xóa một lần chi ghi nhận sai: hoàn lại công nợ phải trả bằng một bút toán đảo, trả đợt và đề
     * nghị về trạng thái trước đó. Lần chi đang ghép sao kê thì phải gỡ ghép trước.
     */
    async removePayment(requestId: string, paymentId: string, reason: string, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const initial = await tx.purchaseTermPaymentRequest.findFirst({
                where: { id: requestId, purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL } },
                include: { supplierInvoice: { include: { openItem: true } } },
            })
            const orderLevel = !!initial && !initial.supplierInvoiceId
            if (!initial || (!orderLevel && !initial.supplierInvoice?.openItem))
                throw new NotFoundException('COMMERCIAL_PAYMENT_REQUEST_NOT_FOUND')
            // Cùng thứ tự khóa với recordPayment.
            if (orderLevel) {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ap-order:${initial.purchaseOrderId}`}))`
            } else {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ap:${initial.supplierInvoice!.openItem!.id}`}))`
            }
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payreq:${requestId}`}))`

            const request = await tx.purchaseTermPaymentRequest.findFirst({
                where: { id: requestId, purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL } },
                include: {
                    payments: { include: { reconciliations: { where: { reversedAt: null }, select: { id: true } } } },
                    supplierInvoice: { include: { openItem: true } },
                    plan: { include: { lines: true } },
                },
            })
            const openItem = request?.supplierInvoice?.openItem ?? null
            const payment = request?.payments.find((item) => item.id === paymentId)
            if (!request || (!orderLevel && !openItem) || !payment) throw new NotFoundException('COMMERCIAL_PAYMENT_NOT_FOUND')
            if (payment.reconciliations.length) {
                throw new BadRequestException({
                    code: 'COMMERCIAL_PAYMENT_RECONCILED',
                    message: 'Lần chi này đang ghép với sao kê. Hãy gỡ ghép ở màn sao kê trước khi xóa.',
                })
            }

            const amount = new Prisma.Decimal(payment.amountVnd)
            if (openItem) {
                const ledgerEntry = await tx.payableLedgerEntry.findUnique({
                    where: { idempotencyKey: `commercial-payment:${payment.id}` },
                })
                await tx.payableLedgerEntry.create({
                    data: {
                        openItemId: openItem.id,
                        type: PayableEntryType.REVERSAL,
                        amountDelta: amount,
                        reversalOfId: ledgerEntry?.id ?? null,
                        idempotencyKey: `commercial-payment:${payment.id}:reversal`,
                        effectiveAt: new Date(),
                    },
                })
                const outstandingAmount = new Prisma.Decimal(openItem.outstandingAmount).plus(amount)
                await tx.payableOpenItem.update({
                    where: { id: openItem.id },
                    data: {
                        outstandingAmount,
                        status: outstandingAmount.greaterThanOrEqualTo(openItem.originalAmount)
                            ? PayableOpenItemStatus.OPEN
                            : PayableOpenItemStatus.PARTIALLY_SETTLED,
                        version: { increment: 1 },
                    },
                })
            } else {
                // Chi theo đơn: trả lại công nợ các hóa đơn đã trừ bằng lần chi này.
                await reversePrepayment(tx, request.purchaseOrderId, payment.id)
            }

            // Bản ghi ghép đã hủy trước đó vẫn trỏ tới lần chi; nội dung của chúng đã nằm trong nhật ký.
            await tx.commercialPaymentReconciliation.deleteMany({ where: { paymentId: payment.id } })
            await tx.paymentRequestPayment.delete({ where: { id: payment.id } })
            // Tiền trả trước còn dư của các lần chi khác của đơn bù vào chỗ vừa trả lại.
            if (orderLevel) await applyOrderPrepayments(tx, request.purchaseOrderId)

            const remaining = request.payments.filter((item) => item.id !== payment.id)
            const planLine = request.plan?.lines.find((line) => line.id === payment.planLineId)
            if (planLine) {
                const linePaid = remaining
                    .filter((item) => item.planLineId === planLine.id)
                    .reduce((sum, item) => sum.plus(item.amountVnd), new Prisma.Decimal(0))
                await tx.paymentRequestPlanLine.update({
                    where: { id: planLine.id },
                    data: {
                        status: linePaid.greaterThanOrEqualTo(planLine.amountVnd)
                            ? PaymentPlanLineStatus.PAID
                            : linePaid.greaterThan(0)
                              ? PaymentPlanLineStatus.PARTIALLY_PAID
                              : PaymentPlanLineStatus.PLANNED,
                    },
                })
            }
            // Chỉ lùi trạng thái khi đề nghị đang ở bước chi; kế hoạch đang điều chỉnh thì giữ nguyên.
            const payingStatuses: TermPaymentRequestStatus[] = [TermPaymentRequestStatus.PAID, TermPaymentRequestStatus.PARTIALLY_PAID]
            const updated = payingStatuses.includes(request.status)
                ? await tx.purchaseTermPaymentRequest.update({
                      where: { id: request.id },
                      data: {
                          status: remaining.length
                              ? TermPaymentRequestStatus.PARTIALLY_PAID
                              : request.plan
                                ? TermPaymentRequestStatus.APPROVED
                                : TermPaymentRequestStatus.BANK_VERIFIED,
                      },
                  })
                : request
            await tx.auditLog.create({
                data: {
                    moduleCode: 'BANKING',
                    action: 'COMMERCIAL_PAYMENT_REMOVED',
                    entityId: payment.id,
                    userId: actorId ?? null,
                    method: 'POST',
                    path: `/commercial-purchases/${request.purchaseOrderId}/payment-requests/${request.id}/payments/${payment.id}/remove`,
                    statusCode: 200,
                    before: {
                        paymentRequestId: request.id,
                        planLineId: payment.planLineId,
                        amountVnd: amount.toString(),
                        paidAt: payment.paidAt.toISOString().slice(0, 10),
                        sourceBankAccountId: payment.sourceBankAccountId,
                        fundingSource: payment.fundingSource,
                        proofFileUrl: payment.proofFileUrl,
                        note: payment.note,
                    },
                    after: { reason: reason.trim(), requestStatus: updated.status },
                },
            })
            return updated
        })
    }
}
