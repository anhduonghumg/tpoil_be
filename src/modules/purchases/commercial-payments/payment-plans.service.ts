import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
    BankTxnDirection,
    BankTxnMatchStatus,
    BankTxnReconciliationStatus,
    PaymentPlanLineStatus,
    PaymentPlanMethod,
    PaymentPlanStatus,
    Prisma,
    PurchaseBizType,
    PurchaseOrderType,
    TermPaymentBatchItemStatus,
    TermPaymentRequestStatus,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { PURCHASE_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SavePaymentPlanDto } from './dto/payment-plan.dto'

type Tx = Prisma.TransactionClient

const REQUEST_INCLUDE = {
    purchaseOrder: {
        select: {
            id: true,
            orderNo: true,
            orderType: true,
            bizType: true,
            createdById: true,
            supplierCustomerId: true,
            supplier: {
                select: {
                    code: true,
                    name: true,
                    // Danh sách ngân hàng người nhận để chọn khi lập kế hoạch.
                    bankAccounts: {
                        where: { isActive: true },
                        orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
                        select: { id: true, bankName: true, bankCode: true, accountNo: true, accountName: true, isDefault: true },
                    },
                },
            },
        },
    },
    supplierInvoice: { select: { id: true, invoiceNo: true, invoiceDate: true } },
    payments: {
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
        include: { sourceBankAccount: { select: { id: true, bankCode: true, bankName: true, accountNo: true } } },
    },
    plan: {
        include: {
            lines: {
                orderBy: [{ sortOrder: 'asc' }, { plannedDate: 'asc' }],
                include: {
                    bankAccount: { select: { id: true, bankCode: true, bankName: true, accountNo: true } },
                    disbursementTransaction: { select: { id: true, txnDate: true, amount: true, description: true, externalRef: true } },
                    // Đơn TE chi từng đợt qua bảng kê; dòng đã hủy / lỗi không còn giữ đợt.
                    batchItems: {
                        where: { status: { notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED] } },
                        select: {
                            id: true,
                            status: true,
                            amountVnd: true,
                            paidAmountVnd: true,
                            batch: { select: { id: true, batchNo: true, batchDate: true } },
                        },
                    },
                },
            },
        },
    },
} satisfies Prisma.PurchaseTermPaymentRequestInclude

type RequestWithPlan = Prisma.PurchaseTermPaymentRequestGetPayload<{ include: typeof REQUEST_INCLUDE }>

/**
 * Kế hoạch thanh toán cho đề nghị thanh toán đơn TE/TM.
 *
 * Mua hàng gửi đề nghị → ngân hàng lập kế hoạch (nhiều đợt, nhiều tài khoản, chuyển khoản hoặc
 * giải ngân) → giám đốc duyệt đề nghị kèm kế hoạch → chi theo từng đợt.
 */
@Injectable()
export class PaymentPlansService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly notificationOutbox: NotificationOutboxService,
    ) {}

    private sum(values: Prisma.Decimal.Value[]) {
        return values.reduce<Prisma.Decimal>((total, value) => total.plus(value), new Prisma.Decimal(0))
    }

    private lineStatus(amount: Prisma.Decimal, paid: Prisma.Decimal) {
        if (paid.greaterThanOrEqualTo(amount)) return PaymentPlanLineStatus.PAID
        return paid.greaterThan(0) ? PaymentPlanLineStatus.PARTIALLY_PAID : PaymentPlanLineStatus.PLANNED
    }

    /**
     * Số đã chi của từng đợt. Đơn TM chi bằng lần chi ghi nhận trên đề nghị; đơn TE chi qua dòng
     * bảng kê, nên cộng cả hai nguồn.
     */
    private paidByLine(request: RequestWithPlan) {
        const paid = new Map<string, Prisma.Decimal>()
        const add = (lineId: string, amount: Prisma.Decimal.Value) =>
            paid.set(lineId, (paid.get(lineId) ?? new Prisma.Decimal(0)).plus(amount))
        for (const payment of request.payments) if (payment.planLineId) add(payment.planLineId, payment.amountVnd)
        for (const line of request.plan?.lines ?? []) for (const item of line.batchItems) add(line.id, item.paidAmountVnd)
        return paid
    }

    private response(request: RequestWithPlan) {
        const paidByLine = this.paidByLine(request)
        const unplannedPaid = this.sum(request.payments.filter((payment) => !payment.planLineId).map((payment) => payment.amountVnd))
        const paidAmount = this.sum([unplannedPaid, ...paidByLine.values()])
        const plan = request.plan
            ? {
                  ...request.plan,
                  lines: request.plan.lines.map((line) => {
                      const linePaid = paidByLine.get(line.id) ?? new Prisma.Decimal(0)
                      return { ...line, paidAmount: linePaid, remainingAmount: line.amountVnd.minus(linePaid) }
                  }),
              }
            : null
        return { ...request, plan, paidAmount, remainingAmount: request.amountVnd.minus(paidAmount) }
    }

    private async lock(tx: Tx, requestId: string) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payreq:${requestId}`}))`
        const request = await tx.purchaseTermPaymentRequest.findUnique({ where: { id: requestId }, include: REQUEST_INCLUDE })
        if (!request) throw new NotFoundException('PAYMENT_REQUEST_NOT_FOUND')
        return request
    }

    private entityTypeOf(request: RequestWithPlan) {
        if (request.purchaseOrder.bizType === PurchaseBizType.TERM) return 'TERM_PURCHASE'
        return request.purchaseOrder.orderType === PurchaseOrderType.LOT ? 'COMMERCIAL_PURCHASE' : 'COMMERCIAL_PURCHASE_RETAIL'
    }

    private async notify(tx: Tx, eventType: string, request: RequestWithPlan, dedupeSuffix: string, payload: Record<string, unknown>) {
        await this.notificationOutbox.emit(
            {
                eventType,
                aggregateType: 'COMMERCIAL_PURCHASE_PAYMENT',
                aggregateId: request.id,
                dedupeKey: `${eventType}:${request.id}:${dedupeSuffix}`,
                payload: {
                    entityType: this.entityTypeOf(request),
                    entityId: request.purchaseOrderId,
                    workItemSourceType: 'COMMERCIAL_PURCHASE_PAYMENT',
                    workItemSourceId: request.id,
                    orderNo: request.purchaseOrder.orderNo,
                    requestNo: request.requestNo,
                    ...payload,
                },
            },
            tx,
        )
    }

    async list(statuses?: TermPaymentRequestStatus[]) {
        const requests = await this.prisma.purchaseTermPaymentRequest.findMany({
            where: {
                status: statuses?.length ? { in: statuses } : { notIn: [TermPaymentRequestStatus.CANCELLED, TermPaymentRequestStatus.DRAFT] },
            },
            include: REQUEST_INCLUDE,
            orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
            take: 500,
        })
        return requests.map((request) => this.response(request))
    }

    async detail(requestId: string) {
        const request = await this.prisma.purchaseTermPaymentRequest.findUnique({ where: { id: requestId }, include: REQUEST_INCLUDE })
        if (!request) throw new NotFoundException('PAYMENT_REQUEST_NOT_FOUND')
        return this.response(request)
    }

    private assertPlannable(request: RequestWithPlan) {
        if (
            request.status !== TermPaymentRequestStatus.PENDING_BANK_PLAN &&
            request.status !== TermPaymentRequestStatus.DIRECTOR_REJECTED
        ) {
            throw new BadRequestException({
                code: 'PAYMENT_REQUEST_NOT_AWAITING_PLAN',
                message: 'Đề nghị không ở bước lập kế hoạch thanh toán.',
            })
        }
    }

    /** Ngân hàng lưu nháp kế hoạch. Đợt đã có lần chi thì không được xóa, đổi tài khoản hay phương thức. */
    async save(requestId: string, dto: SavePaymentPlanDto, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const request = await this.lock(tx, requestId)
            this.assertPlannable(request)

            const total = this.sum(dto.lines.map((line) => line.amountVnd))
            if (!total.equals(request.amountVnd)) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_TOTAL_MISMATCH',
                    message: 'Tổng các đợt phải bằng số tiền đề nghị.',
                })
            }
            const accountIds = [...new Set(dto.lines.map((line) => line.bankAccountId))]
            const accounts = await tx.bankAccount.findMany({ where: { id: { in: accountIds }, isActive: true }, select: { id: true } })
            if (accounts.length !== accountIds.length) throw new BadRequestException('SOURCE_BANK_ACCOUNT_INVALID')
            if (dto.lines.some((line) => line.method === PaymentPlanMethod.DISBURSEMENT && !line.lenderBankName?.trim())) {
                throw new BadRequestException({
                    code: 'DISBURSEMENT_LENDER_REQUIRED',
                    message: 'Đợt giải ngân phải có ngân hàng cho vay.',
                })
            }

            const beneficiaries = new Map(request.purchaseOrder.supplier.bankAccounts.map((account) => [account.id, account]))
            if (dto.lines.some((line) => !beneficiaries.has(line.beneficiaryBankAccountId))) {
                throw new BadRequestException({
                    code: 'BENEFICIARY_BANK_ACCOUNT_INVALID',
                    message: 'Tài khoản người nhận phải là tài khoản đang dùng của nhà cung cấp.',
                })
            }

            const existingLines = request.plan?.lines ?? []
            const paidByLine = this.paidByLine(request)
            const keptIds = new Set(dto.lines.map((line) => line.id).filter((id): id is string => !!id))
            for (const id of keptIds) {
                if (!existingLines.some((line) => line.id === id)) throw new BadRequestException('PAYMENT_PLAN_LINE_NOT_FOUND')
            }
            const removed = existingLines.filter((line) => !keptIds.has(line.id))
            if (removed.some((line) => paidByLine.has(line.id) || line.batchItems.length)) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_LINE_HAS_PAYMENTS',
                    message: 'Không xóa được đợt đã có lần chi hoặc đã vào bảng kê.',
                })
            }

            const plan = request.plan
                ? await tx.paymentRequestPlan.update({
                      where: { id: request.plan.id },
                      data: { status: PaymentPlanStatus.DRAFT, note: dto.note?.trim() || null },
                  })
                : await tx.paymentRequestPlan.create({
                      data: { paymentRequestId: request.id, note: dto.note?.trim() || null, createdById: actorId ?? null },
                  })
            if (removed.length) await tx.paymentRequestPlanLine.deleteMany({ where: { id: { in: removed.map((line) => line.id) } } })

            for (const [index, line] of dto.lines.entries()) {
                const amount = new Prisma.Decimal(line.amountVnd)
                const isDisbursement = line.method === PaymentPlanMethod.DISBURSEMENT
                const beneficiary = beneficiaries.get(line.beneficiaryBankAccountId)!
                const data = {
                    beneficiaryBankAccountId: beneficiary.id,
                    beneficiaryBankName: beneficiary.bankName,
                    beneficiaryAccountNo: beneficiary.accountNo,
                    beneficiaryAccountName: beneficiary.accountName,
                    sortOrder: index,
                    plannedDate: new Date(`${line.plannedDate.slice(0, 10)}T00:00:00.000Z`),
                    amountVnd: amount,
                    method: line.method,
                    bankAccountId: line.bankAccountId,
                    lenderBankName: isDisbursement ? line.lenderBankName?.trim() || null : null,
                    creditFacilityRef: isDisbursement ? line.creditFacilityRef?.trim() || null : null,
                    note: line.note?.trim() || null,
                }
                const current = line.id ? existingLines.find((item) => item.id === line.id) : undefined
                if (!current) {
                    await tx.paymentRequestPlanLine.create({ data: { planId: plan.id, ...data } })
                    continue
                }
                const paid = paidByLine.get(current.id) ?? new Prisma.Decimal(0)
                // Dòng bảng kê đã chép số tiền, tài khoản và người nhận của đợt để gửi ngân hàng.
                if (
                    current.batchItems.length &&
                    (!amount.equals(current.amountVnd) ||
                        current.bankAccountId !== line.bankAccountId ||
                        current.method !== line.method ||
                        current.beneficiaryBankAccountId !== beneficiary.id)
                ) {
                    throw new BadRequestException({
                        code: 'PAYMENT_PLAN_LINE_IN_BATCH',
                        message: `Đợt đã vào bảng kê ${current.batchItems[0].batch.batchNo} nên chỉ đổi được ngày dự kiến.`,
                    })
                }
                if (paid.greaterThan(0)) {
                    if (current.bankAccountId !== line.bankAccountId || current.method !== line.method) {
                        throw new BadRequestException({
                            code: 'PAYMENT_PLAN_LINE_HAS_PAYMENTS',
                            message: 'Đợt đã có lần chi thì không đổi được tài khoản hay phương thức.',
                        })
                    }
                    if (amount.lessThan(paid)) {
                        throw new BadRequestException({
                            code: 'PAYMENT_PLAN_LINE_BELOW_PAID',
                            message: 'Số tiền của đợt không được nhỏ hơn số đã chi.',
                        })
                    }
                }
                if (current.disbursementTransactionId && (!isDisbursement || current.bankAccountId !== line.bankAccountId)) {
                    throw new BadRequestException({
                        code: 'PAYMENT_PLAN_LINE_HAS_DISBURSEMENT',
                        message: 'Đợt đã gắn dòng giải ngân trên sao kê; hãy gỡ dòng đó trước khi đổi tài khoản hay phương thức.',
                    })
                }
                await tx.paymentRequestPlanLine.update({
                    where: { id: current.id },
                    data: { ...data, status: this.lineStatus(amount, paid) },
                })
            }
            return this.response(await this.lock(tx, requestId))
        })
    }

    /** Ngân hàng gửi kế hoạch cho giám đốc duyệt. */
    async submit(requestId: string, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const request = await this.lock(tx, requestId)
            this.assertPlannable(request)
            const plan = request.plan
            if (!plan?.lines.length) {
                throw new BadRequestException({ code: 'PAYMENT_PLAN_REQUIRED', message: 'Chưa có kế hoạch thanh toán.' })
            }
            if (!this.sum(plan.lines.map((line) => line.amountVnd)).equals(request.amountVnd)) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_TOTAL_MISMATCH',
                    message: 'Tổng các đợt phải bằng số tiền đề nghị.',
                })
            }
            if (plan.lines.some((line) => !line.beneficiaryAccountNo)) {
                throw new BadRequestException({
                    code: 'BENEFICIARY_BANK_ACCOUNT_REQUIRED',
                    message: 'Có đợt chưa chọn ngân hàng người nhận.',
                })
            }
            const now = new Date()
            await tx.paymentRequestPlan.update({
                where: { id: plan.id },
                data: {
                    status: PaymentPlanStatus.PENDING_APPROVAL,
                    submittedById: actorId ?? null,
                    submittedAt: now,
                    decidedById: null,
                    decidedAt: null,
                    decisionNote: null,
                },
            })
            await tx.purchaseTermPaymentRequest.update({
                where: { id: request.id },
                data: { status: TermPaymentRequestStatus.PENDING_DIRECTOR_APPROVAL, returnedReason: null },
            })
            await this.notify(tx, PURCHASE_NOTIFICATION_EVENTS.PAYMENT_APPROVAL_REQUESTED, request, `v${plan.version}:${now.toISOString()}`, {
                actionRequired: true,
                // Gửi duyệt cũng đóng việc "sửa đề nghị" còn treo sau lần giám đốc từ chối trước.
                resolvedActions: ['PLAN_PURCHASE_PAYMENT', 'EDIT_PURCHASE_PAYMENT'],
                recipientPermissionCodes: [PERMISSIONS.purchases.approvePaymentRequest],
                excludeUserIds: actorId ? [actorId] : [],
            })
            return this.response(await this.lock(tx, requestId))
        })
    }

    /** Giám đốc duyệt hoặc từ chối đề nghị kèm kế hoạch. Từ chối thì báo cả mua hàng và ngân hàng. */
    async decide(requestId: string, approve: boolean, note: string | undefined, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const request = await this.lock(tx, requestId)
            if (request.status !== TermPaymentRequestStatus.PENDING_DIRECTOR_APPROVAL) {
                throw new BadRequestException('COMMERCIAL_PAYMENT_REQUEST_NOT_PENDING_APPROVAL')
            }
            const plan = request.plan
            if (!plan || plan.status !== PaymentPlanStatus.PENDING_APPROVAL) {
                throw new BadRequestException({ code: 'PAYMENT_PLAN_REQUIRED', message: 'Đề nghị chưa có kế hoạch thanh toán chờ duyệt.' })
            }
            if (!approve && !note?.trim()) {
                throw new BadRequestException({ code: 'REJECT_REASON_REQUIRED', message: 'Cần nhập lý do từ chối.' })
            }
            const now = new Date()
            const hasPayments = request.payments.length > 0 || [...this.paidByLine(request).values()].some((paid) => paid.greaterThan(0))
            await tx.paymentRequestPlan.update({
                where: { id: plan.id },
                data: {
                    status: approve ? PaymentPlanStatus.APPROVED : PaymentPlanStatus.REJECTED,
                    decidedById: actorId ?? null,
                    decidedAt: now,
                    decisionNote: note?.trim() || null,
                },
            })
            await tx.purchaseTermPaymentRequest.update({
                where: { id: request.id },
                data: approve
                    ? {
                          status: plan.lines.every((line) => line.status === PaymentPlanLineStatus.PAID)
                              ? TermPaymentRequestStatus.PAID
                              : hasPayments
                                ? TermPaymentRequestStatus.PARTIALLY_PAID
                                : TermPaymentRequestStatus.APPROVED,
                          approvedById: actorId ?? null,
                          approvedAt: now,
                          approvalNote: note?.trim() || null,
                      }
                    : { status: TermPaymentRequestStatus.DIRECTOR_REJECTED, approvalNote: note?.trim() || null },
            })
            const involved = [request.purchaseOrder.createdById, plan.createdById, plan.submittedById].filter((id): id is string => !!id)
            await this.notify(
                tx,
                approve ? PURCHASE_NOTIFICATION_EVENTS.PAYMENT_APPROVED : PURCHASE_NOTIFICATION_EVENTS.PAYMENT_REJECTED,
                request,
                `v${plan.version}:${now.toISOString()}`,
                {
                    rejectReason: note?.trim() ?? '',
                    // Duyệt: ngân hàng có việc "Chi tiền" (mua hàng liên quan chỉ nhận để biết); việc đóng khi
                    // chi đủ (TM), bảng kê gửi đủ các đợt (TERM) hoặc đề nghị bị hủy/điều chỉnh.
                    // Từ chối: người lập kế hoạch sửa kế hoạch.
                    actionRequired: true,
                    ...(approve ? { actionPermissionCodes: [PERMISSIONS.banking.update] } : {}),
                    resolvedActions: ['REVIEW_PURCHASE_PAYMENT'],
                    recipientUserIds: [...new Set(involved)],
                    // Người lập kế hoạch thanh toán chi tiền (đã duyệt) hoặc sửa kế hoạch (bị từ chối); mua hàng
                    // liên quan nằm trong danh sách người dính tới đề nghị.
                    recipientPermissionCodes: [PERMISSIONS.banking.update],
                    excludeUserIds: actorId ? [actorId] : [],
                },
            )
            return this.response(await this.lock(tx, requestId))
        })
    }

    /** Điều chỉnh kế hoạch đã duyệt: lưu bản cũ vào nhật ký, mở lại để sửa và phải duyệt lại. */
    async revise(requestId: string, reason: string, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const request = await this.lock(tx, requestId)
            const plan = request.plan
            const revisable =
                request.status === TermPaymentRequestStatus.APPROVED || request.status === TermPaymentRequestStatus.PARTIALLY_PAID
            if (!revisable || !plan || plan.status !== PaymentPlanStatus.APPROVED) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_NOT_REVISABLE',
                    message: 'Chỉ điều chỉnh được kế hoạch đã duyệt và chưa chi xong.',
                })
            }
            await tx.auditLog.create({
                data: {
                    moduleCode: 'BANKING',
                    action: 'PAYMENT_PLAN_REVISED',
                    entityId: plan.id,
                    userId: actorId ?? null,
                    method: 'POST',
                    path: `/banking/payment-plans/${requestId}/revise`,
                    statusCode: 200,
                    before: {
                        version: plan.version,
                        lines: plan.lines.map((line) => ({
                            id: line.id,
                            plannedDate: line.plannedDate.toISOString().slice(0, 10),
                            amountVnd: line.amountVnd.toString(),
                            method: line.method,
                            bankAccountId: line.bankAccountId,
                            beneficiaryBankName: line.beneficiaryBankName,
                            beneficiaryAccountNo: line.beneficiaryAccountNo,
                            lenderBankName: line.lenderBankName,
                            creditFacilityRef: line.creditFacilityRef,
                            status: line.status,
                        })),
                    },
                    after: { version: plan.version + 1, reason: reason.trim() },
                },
            })
            await tx.paymentRequestPlan.update({
                where: { id: plan.id },
                data: { status: PaymentPlanStatus.DRAFT, version: { increment: 1 } },
            })
            await tx.purchaseTermPaymentRequest.update({
                where: { id: request.id },
                data: { status: TermPaymentRequestStatus.PENDING_BANK_PLAN },
            })
            // Kế hoạch mở lại để sửa và phải duyệt lại: việc "Chi tiền" của bản đã duyệt không còn.
            await this.notify(tx, PURCHASE_NOTIFICATION_EVENTS.PAYMENT_PLAN_REVISED, request, `v${plan.version}:${new Date().toISOString()}`, {
                silent: true,
                resolvedActions: ['PROCESS_PURCHASE_PAYMENT'],
            })
            return this.response(await this.lock(tx, requestId))
        })
    }

    /** Ngân hàng trả đề nghị về mua hàng khi hồ sơ thiếu, thay cho bước "kiểm tra hồ sơ" cũ. */
    async returnToPurchasing(requestId: string, reason: string, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const request = await this.lock(tx, requestId)
            this.assertPlannable(request)
            if (request.payments.length || request.plan?.lines.some((line) => line.batchItems.length)) {
                throw new BadRequestException({
                    code: 'PAYMENT_REQUEST_HAS_PAYMENTS',
                    message: 'Đề nghị đã có lần chi hoặc đã vào bảng kê nên không trả lại mua hàng được.',
                })
            }
            const updated = await tx.purchaseTermPaymentRequest.update({
                where: { id: request.id },
                data: { status: TermPaymentRequestStatus.BANK_RETURNED, returnedReason: reason.trim() },
            })
            await this.notify(tx, PURCHASE_NOTIFICATION_EVENTS.PAYMENT_BANK_RETURNED, request, updated.updatedAt.toISOString(), {
                returnedReason: reason.trim(),
                actionRequired: true,
                resolvedActions: ['PLAN_PURCHASE_PAYMENT'],
                // Người lập đơn sửa hồ sơ; chỉ khi đơn không còn người lập mới báo cả bộ phận mua hàng.
                recipientUserIds: request.purchaseOrder.createdById ? [request.purchaseOrder.createdById] : [],
                recipientPermissionCodes: request.purchaseOrder.createdById ? [] : [PERMISSIONS.purchases.update],
                excludeUserIds: actorId ? [actorId] : [],
            })
            return this.response(await this.lock(tx, requestId))
        })
    }

    /**
     * Hủy đề nghị khi chưa có tiền nào đi: chưa có lần chi và chưa có đợt nào nằm trong bảng kê.
     * Đã chi rồi thì phải xóa lần chi / hủy bảng kê trước.
     */
    async cancel(requestId: string, reason: string, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const request = await this.lock(tx, requestId)
            const cancellable: TermPaymentRequestStatus[] = [
                TermPaymentRequestStatus.DRAFT,
                TermPaymentRequestStatus.SUBMITTED,
                TermPaymentRequestStatus.PENDING_BANK_PLAN,
                TermPaymentRequestStatus.PENDING_DIRECTOR_APPROVAL,
                TermPaymentRequestStatus.DIRECTOR_REJECTED,
                TermPaymentRequestStatus.BANK_RETURNED,
                TermPaymentRequestStatus.BANK_VERIFIED,
                TermPaymentRequestStatus.APPROVED,
            ]
            const activeBatchItems = await tx.termPaymentBatchItem.count({
                where: {
                    paymentRequestId: request.id,
                    status: { notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED] },
                },
            })
            if (!cancellable.includes(request.status) || request.payments.length || activeBatchItems) {
                throw new BadRequestException({
                    code: 'PAYMENT_REQUEST_NOT_CANCELLABLE',
                    message: 'Đề nghị đã có lần chi hoặc đã vào bảng kê. Hãy xóa lần chi / hủy bảng kê trước khi hủy đề nghị.',
                })
            }
            const updated = await tx.purchaseTermPaymentRequest.update({
                where: { id: request.id },
                data: { status: TermPaymentRequestStatus.CANCELLED, returnedReason: reason.trim() },
            })
            await tx.auditLog.create({
                data: {
                    moduleCode: 'BANKING',
                    action: 'PAYMENT_REQUEST_CANCELLED',
                    entityId: request.id,
                    userId: actorId ?? null,
                    method: 'POST',
                    path: `/banking/payment-plans/${requestId}/cancel`,
                    statusCode: 200,
                    before: { status: request.status, amountVnd: request.amountVnd.toString() },
                    after: { status: updated.status, reason: reason.trim() },
                },
            })
            const involved = [request.purchaseOrder.createdById, request.plan?.createdById, request.plan?.submittedById].filter(
                (id): id is string => !!id,
            )
            await this.notify(tx, PURCHASE_NOTIFICATION_EVENTS.PAYMENT_CANCELLED, request, updated.updatedAt.toISOString(), {
                cancelReason: reason.trim(),
                actionRequired: false,
                resolvedActions: ['PLAN_PURCHASE_PAYMENT', 'REVIEW_PURCHASE_PAYMENT', 'EDIT_PURCHASE_PAYMENT', 'PROCESS_PURCHASE_PAYMENT'],
                recipientUserIds: [...new Set(involved)],
                excludeUserIds: actorId ? [actorId] : [],
            })
            return this.response(await this.lock(tx, requestId))
        })
    }

    /** Mua hàng gửi lại đề nghị bị trả / bị từ chối: quay về bước ngân hàng lập kế hoạch. */
    async resubmit(requestId: string, note: string | undefined, actorId?: string | null, amountVnd?: number) {
        return this.prisma.$transaction(async (tx) => {
            const request = await this.lock(tx, requestId)
            if (
                request.status !== TermPaymentRequestStatus.BANK_RETURNED &&
                request.status !== TermPaymentRequestStatus.DIRECTOR_REJECTED
            ) {
                throw new BadRequestException('COMMERCIAL_PAYMENT_REQUEST_NOT_RETURNED')
            }
            // Mua hàng sửa được số tiền đề nghị đơn TE khi gửi lại. Kế hoạch cũ (nếu có) sẽ lệch tổng,
            // ngân hàng phải chỉnh các đợt cho khớp trước khi gửi duyệt.
            const amount = amountVnd == null ? null : new Prisma.Decimal(amountVnd)
            if (amount && !amount.equals(request.amountVnd)) {
                if (request.purchaseOrder.bizType === PurchaseBizType.COMMERCIAL) {
                    throw new BadRequestException({
                        code: 'PAYMENT_REQUEST_AMOUNT_FIXED',
                        message: 'Đề nghị đơn TM không sửa số tiền khi gửi lại. Muốn đổi số tiền thì hủy đề nghị và lập đề nghị mới.',
                    })
                }
                const committed = this.sum(
                    (request.plan?.lines ?? [])
                        .filter((line) => line.batchItems.length)
                        .map((line) => line.amountVnd),
                )
                if (amount.lessThan(committed)) {
                    throw new BadRequestException({
                        code: 'PAYMENT_REQUEST_AMOUNT_BELOW_COMMITTED',
                        message: 'Số tiền đề nghị không được nhỏ hơn tổng các đợt đã vào bảng kê.',
                    })
                }
            }
            const updated = await tx.purchaseTermPaymentRequest.update({
                where: { id: request.id },
                data: {
                    status: TermPaymentRequestStatus.PENDING_BANK_PLAN,
                    note: note?.trim() || request.note,
                    ...(amount ? { amountVnd: amount } : {}),
                    returnedReason: null,
                },
            })
            await this.notifyPlanRequested(tx, request, updated.updatedAt.toISOString(), actorId)
            return this.response(await this.lock(tx, requestId))
        })
    }

    /** Báo ngân hàng có đề nghị cần lập kế hoạch thanh toán. */
    async notifyPlanRequested(tx: Tx, request: RequestWithPlan, dedupeSuffix: string, actorId?: string | null) {
        await this.notify(tx, PURCHASE_NOTIFICATION_EVENTS.PAYMENT_PLAN_REQUESTED, request, dedupeSuffix, {
            actionRequired: true,
            resolvedActions: ['EDIT_PURCHASE_PAYMENT'],
            recipientPermissionCodes: [PERMISSIONS.banking.update],
            excludeUserIds: actorId ? [actorId] : [],
        })
    }

    /** Dùng khi mua hàng tạo hoặc gửi lại đề nghị (TE/TM), trong transaction của nơi gọi. */
    async notifyRequestSent(tx: Tx, requestId: string, dedupeSuffix = 'created', actorId?: string | null) {
        const request = await tx.purchaseTermPaymentRequest.findUnique({ where: { id: requestId }, include: REQUEST_INCLUDE })
        if (request) await this.notifyPlanRequested(tx, request, dedupeSuffix, actorId)
    }

    /**
     * Giải ngân về tài khoản công ty tạo hai dòng trên sao kê: tiền vào (khoản vay) và tiền ra
     * (chuyển cho nhà cung cấp). Dòng tiền ra ghép với lần chi như chuyển khoản; dòng tiền vào
     * gắn vào đợt ở đây để không bị coi là tiền khách trả.
     */
    async linkDisbursement(lineId: string, bankTransactionId: string, actorId?: string | null) {
        const requestId = await this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'bank:' + bankTransactionId}))`
            const line = await tx.paymentRequestPlanLine.findUnique({ where: { id: lineId }, include: { plan: true } })
            if (!line) throw new NotFoundException('PAYMENT_PLAN_LINE_NOT_FOUND')
            if (line.method !== PaymentPlanMethod.DISBURSEMENT) {
                throw new BadRequestException({ code: 'PAYMENT_PLAN_LINE_NOT_DISBURSEMENT', message: 'Đợt này không phải giải ngân.' })
            }
            if (line.plan.status !== PaymentPlanStatus.APPROVED) {
                throw new BadRequestException({ code: 'PAYMENT_PLAN_NOT_APPROVED', message: 'Kế hoạch thanh toán chưa được duyệt.' })
            }
            if (line.disbursementTransactionId) {
                throw new BadRequestException({ code: 'PAYMENT_PLAN_LINE_HAS_DISBURSEMENT', message: 'Đợt này đã gắn dòng giải ngân.' })
            }
            const transaction = await tx.bankTransaction.findUnique({
                where: { id: bankTransactionId },
                include: {
                    receivableAllocations: { where: { status: 'ACTIVE' }, select: { id: true } },
                    customerReceipt: { select: { id: true } },
                    disbursementPlanLines: { select: { id: true } },
                },
            })
            if (!transaction) throw new NotFoundException('BANK_TRANSACTION_NOT_FOUND')
            if (transaction.direction !== BankTxnDirection.IN) {
                throw new BadRequestException({ code: 'ONLY_IN_TRANSACTION_SUPPORTED', message: 'Dòng giải ngân phải là giao dịch tiền vào.' })
            }
            if (transaction.bankAccountId !== line.bankAccountId) {
                throw new BadRequestException({
                    code: 'DISBURSEMENT_BANK_ACCOUNT_MISMATCH',
                    message: 'Dòng sao kê không thuộc tài khoản nhận giải ngân của đợt.',
                })
            }
            if (
                transaction.matchStatus !== BankTxnMatchStatus.UNMATCHED ||
                transaction.isConfirmed ||
                transaction.receivableAllocations.length ||
                transaction.customerReceipt ||
                transaction.disbursementPlanLines.length
            ) {
                throw new BadRequestException({ code: 'BANK_TRANSACTION_ALREADY_MATCHED', message: 'Giao dịch này đã được xử lý.' })
            }
            await tx.paymentRequestPlanLine.update({ where: { id: lineId }, data: { disbursementTransactionId: bankTransactionId } })
            await tx.bankTransaction.update({
                where: { id: bankTransactionId },
                data: {
                    matchStatus: BankTxnMatchStatus.MANUAL_MATCHED,
                    reconciliationStatus: BankTxnReconciliationStatus.ALLOCATED,
                    counterpartyType: 'OTHER',
                    isConfirmed: true,
                    confirmedAt: new Date(),
                    confirmedBy: actorId ?? null,
                },
            })
            await tx.auditLog.create({
                data: {
                    moduleCode: 'BANKING',
                    action: 'PAYMENT_PLAN_DISBURSEMENT_LINKED',
                    entityId: lineId,
                    userId: actorId ?? null,
                    method: 'POST',
                    path: `/banking/payment-plans/lines/${lineId}/disbursement`,
                    statusCode: 200,
                    after: { bankTransactionId, amount: transaction.amount.toString() },
                },
            })
            return line.plan.paymentRequestId
        })
        return this.detail(requestId)
    }

    async unlinkDisbursement(lineId: string, actorId?: string | null) {
        const requestId = await this.prisma.$transaction(async (tx) => {
            const line = await tx.paymentRequestPlanLine.findUnique({ where: { id: lineId }, include: { plan: true } })
            if (!line) throw new NotFoundException('PAYMENT_PLAN_LINE_NOT_FOUND')
            const bankTransactionId = line.disbursementTransactionId
            if (!bankTransactionId) {
                throw new BadRequestException({ code: 'PAYMENT_PLAN_LINE_NO_DISBURSEMENT', message: 'Đợt này chưa gắn dòng giải ngân.' })
            }
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'bank:' + bankTransactionId}))`
            await tx.paymentRequestPlanLine.update({ where: { id: lineId }, data: { disbursementTransactionId: null } })
            await tx.bankTransaction.update({
                where: { id: bankTransactionId },
                data: {
                    matchStatus: BankTxnMatchStatus.UNMATCHED,
                    reconciliationStatus: BankTxnReconciliationStatus.PENDING,
                    counterpartyType: null,
                    isConfirmed: false,
                    confirmedAt: null,
                    confirmedBy: null,
                },
            })
            await tx.auditLog.create({
                data: {
                    moduleCode: 'BANKING',
                    action: 'PAYMENT_PLAN_DISBURSEMENT_UNLINKED',
                    entityId: lineId,
                    userId: actorId ?? null,
                    method: 'DELETE',
                    path: `/banking/payment-plans/lines/${lineId}/disbursement`,
                    statusCode: 200,
                    before: { bankTransactionId },
                },
            })
            return line.plan.paymentRequestId
        })
        return this.detail(requestId)
    }
}
