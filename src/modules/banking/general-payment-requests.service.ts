import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { auditLine, auditMoney, recordAudit } from 'src/audit/audit-record'
import {
    BankTxnDirection,
    BankTxnMatchStatus,
    BankTxnReconciliationStatus,
    GeneralPaymentRequestStatus,
    PaymentFundingSource,
    Prisma,
} from '@prisma/client'
import { PrismaService } from '../../infra/prisma/prisma.service'
import { CommercialPaymentReconciliationService } from './commercial-payment-reconciliation.service'
import { NotificationOutboxService } from '../notifications/notification-outbox.service'
import { notifyInsurancePayment } from '../notifications/insurance-payment-notify'
import {
    CreateGeneralPaymentRequestDto,
    GeneralPaymentRequestDecisionDto,
    RecordGeneralPaymentDto,
    MatchGeneralPaymentReconciliationDto,
    ReverseGeneralPaymentReconciliationDto,
} from './general-payment-request.dto'

@Injectable()
export class GeneralPaymentRequestsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly commercialReconciliation: CommercialPaymentReconciliationService,
        private readonly notificationOutbox: NotificationOutboxService,
    ) {}

    async list() {
        const requests = await this.prisma.generalPaymentRequest.findMany({
            orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
            include: {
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
                paidAmount,
                remainingAmount: request.amountVnd.minus(paidAmount),
            }
        })
    }

    async create(dto: CreateGeneralPaymentRequestDto, actorId?: string | null) {
        const requestDate = new Date(dto.requestDate)
        const period = dto.requestDate.slice(0, 7).replace('-', '')
        return this.prisma.$transaction(async (tx) => {
            const sequence = await tx.documentSequence.upsert({
                where: { moduleCode_period: { moduleCode: 'GENERAL_PAYMENT_REQUEST', period } },
                create: { moduleCode: 'GENERAL_PAYMENT_REQUEST', period, currentNo: 1 },
                update: { currentNo: { increment: 1 } },
                select: { currentNo: true },
            })
            return tx.generalPaymentRequest.create({
                data: {
                    requestNo: `DNC-${period}-${String(sequence.currentNo).padStart(5, '0')}`,
                    requestDate,
                    category: dto.category,
                    beneficiaryName: dto.beneficiaryName.trim(),
                    beneficiaryTaxCode: dto.beneficiaryTaxCode?.trim() || null,
                    beneficiaryAccountNo: dto.beneficiaryAccountNo?.trim() || null,
                    beneficiaryAccountName: dto.beneficiaryAccountName?.trim() || null,
                    beneficiaryBankName: dto.beneficiaryBankName?.trim() || null,
                    content: dto.content.trim(),
                    referenceNo: dto.referenceNo?.trim() || null,
                    invoiceNo: dto.invoiceNo?.trim() || null,
                    amountVnd: new Prisma.Decimal(dto.amountVnd),
                    paymentDeadline: dto.paymentDeadline ? new Date(dto.paymentDeadline) : null,
                    note: dto.note?.trim() || null,
                    createdById: actorId ?? null,
                },
            })
        })
    }

    async decide(id: string, approve: boolean, note: string | undefined, actorId?: string | null) {
        const request = await this.find(id)
        if (request.status !== GeneralPaymentRequestStatus.PENDING_APPROVAL) {
            throw new BadRequestException('GENERAL_PAYMENT_REQUEST_NOT_PENDING_APPROVAL')
        }
        const decided = await this.transition({
            // Kèm trạng thái vừa đọc: bấm đúp hoặc hai người cùng xử lý thì lần sau không ghi đè lần trước.
            where: { id, status: request.status },
            data: approve
                ? {
                      status: GeneralPaymentRequestStatus.APPROVED,
                      approvedById: actorId ?? null,
                      approvedAt: new Date(),
                      approvalNote: note?.trim() || null,
                  }
                : {
                      status: GeneralPaymentRequestStatus.REJECTED,
                      approvalNote: note?.trim() || null,
                  },
        })
        await notifyInsurancePayment(this.notificationOutbox, decided, approve ? 'approved' : 'rejected', { note, round: decided.updatedAt.toISOString() })
        return decided
    }

    async bankCheck(id: string, verified: boolean, note: string | undefined, actorId?: string | null) {
        const request = await this.find(id)
        if (request.status !== GeneralPaymentRequestStatus.APPROVED) {
            throw new BadRequestException('GENERAL_PAYMENT_REQUEST_NOT_READY_FOR_BANK_CHECK')
        }
        if (verified && (!request.beneficiaryAccountNo || !request.beneficiaryBankName)) {
            throw new BadRequestException('BENEFICIARY_BANK_ACCOUNT_REQUIRED')
        }
        const checked = await this.transition({
            // Kèm trạng thái vừa đọc: bấm đúp hoặc hai người cùng xử lý thì lần sau không ghi đè lần trước.
            where: { id, status: request.status },
            data: verified
                ? {
                      status: GeneralPaymentRequestStatus.BANK_VERIFIED,
                      bankCheckedById: actorId ?? null,
                      bankCheckedAt: new Date(),
                      bankCheckNote: note?.trim() || null,
                  }
                : {
                      status: GeneralPaymentRequestStatus.BANK_RETURNED,
                      returnedReason: note?.trim() || 'Hồ sơ chưa đủ điều kiện thanh toán',
                  },
        })
        if (!verified) await notifyInsurancePayment(this.notificationOutbox, checked, 'bankReturned', { note: checked.returnedReason, round: checked.updatedAt.toISOString() })
        return checked
    }

    async resubmit(id: string, dto: GeneralPaymentRequestDecisionDto) {
        const request = await this.find(id)
        const resubmittableStatuses: GeneralPaymentRequestStatus[] = [
            GeneralPaymentRequestStatus.REJECTED,
            GeneralPaymentRequestStatus.BANK_RETURNED,
        ]
        if (!resubmittableStatuses.includes(request.status)) {
            throw new BadRequestException('GENERAL_PAYMENT_REQUEST_NOT_RETURNED')
        }
        const resubmitted = await this.transition({
            // Kèm trạng thái vừa đọc: bấm đúp hoặc hai người cùng xử lý thì lần sau không ghi đè lần trước.
            where: { id, status: request.status },
            data: {
                status: GeneralPaymentRequestStatus.PENDING_APPROVAL,
                note: dto.note?.trim() || request.note,
                beneficiaryAccountNo: dto.beneficiaryAccountNo?.trim() || request.beneficiaryAccountNo,
                beneficiaryAccountName: dto.beneficiaryAccountName?.trim() || request.beneficiaryAccountName,
                beneficiaryBankName: dto.beneficiaryBankName?.trim() || request.beneficiaryBankName,
                returnedReason: null,
            },
        })
        await notifyInsurancePayment(this.notificationOutbox, resubmitted, 'requested', { round: resubmitted.updatedAt.toISOString() })
        return resubmitted
    }

    /**
     * Ghi nhận một lần chi. Phòng ngân hàng chỉ một người nên kiểm tra hồ sơ và chi là một bước:
     * hồ sơ vừa được duyệt (APPROVED) chi được luôn, lần chi đầu tiên ghi lại người kiểm tra.
     */
    async recordPayment(
        id: string,
        dto: RecordGeneralPaymentDto,
        actorId?: string | null,
        afterRecord?: (tx: Prisma.TransactionClient, payment: { id: string; amountVnd: Prisma.Decimal }) => Promise<void>,
    ) {
        const fundingSource = dto.fundingSource === 'DIRECT_DISBURSEMENT'
            ? PaymentFundingSource.DIRECT_DISBURSEMENT
            : PaymentFundingSource.OWN_BANK
        return this.prisma.$transaction(async (tx) => {
            // Hai lần ghi nhận chi cùng lúc phải nối đuôi nhau, nếu không cả hai cùng thấy "còn đủ" và chi vượt.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'gpr:' + id}))`
            const request = await tx.generalPaymentRequest.findUnique({
                where: { id },
                include: { payments: true },
            })
            if (!request) throw new NotFoundException('GENERAL_PAYMENT_REQUEST_NOT_FOUND')
            const payableStatuses: GeneralPaymentRequestStatus[] = [
                GeneralPaymentRequestStatus.APPROVED,
                GeneralPaymentRequestStatus.BANK_VERIFIED,
                GeneralPaymentRequestStatus.PARTIALLY_PAID,
            ]
            if (!payableStatuses.includes(request.status)) {
                throw new BadRequestException({ code: 'GENERAL_PAYMENT_REQUEST_NOT_READY_FOR_PAYMENT', message: 'Hồ sơ chưa được duyệt nên chưa chi được.' })
            }
            // Kiểm tra & chi một bước: chuyển khoản thì hồ sơ phải có tài khoản người nhận (trước đây kiểm ở bước kiểm tra).
            if (request.status === GeneralPaymentRequestStatus.APPROVED && fundingSource === PaymentFundingSource.OWN_BANK && (!request.beneficiaryAccountNo || !request.beneficiaryBankName)) {
                throw new BadRequestException({ code: 'BENEFICIARY_BANK_ACCOUNT_REQUIRED', message: 'Hồ sơ chưa có tài khoản người nhận. Trả lại để bổ sung trước khi chi.' })
            }
            const paidAmount = request.payments.reduce(
                (sum, payment) => sum.plus(payment.amountVnd),
                new Prisma.Decimal(0),
            )
            const remainingAmount = request.amountVnd.minus(paidAmount)
            const amount = new Prisma.Decimal(dto.amountVnd)
            if (amount.greaterThan(remainingAmount)) {
                throw new BadRequestException('GENERAL_PAYMENT_AMOUNT_EXCEEDS_REMAINING')
            }
            const source = fundingSource === PaymentFundingSource.OWN_BANK
                ? await tx.bankAccount.findFirst({ where: { id: dto.sourceBankAccountId, isActive: true } })
                : null
            if (fundingSource === PaymentFundingSource.OWN_BANK && !source) {
                throw new BadRequestException('SOURCE_BANK_ACCOUNT_INVALID')
            }
            if (fundingSource === PaymentFundingSource.DIRECT_DISBURSEMENT && (!dto.lenderBankName?.trim() || !dto.disbursementNo?.trim() || !dto.proofFileUrl?.trim())) {
                throw new BadRequestException('DIRECT_DISBURSEMENT_EVIDENCE_REQUIRED')
            }
            const payment = await tx.generalPaymentRequestPayment.create({
                data: {
                    paymentRequestId: id,
                    fundingSource,
                    sourceBankAccountId: source?.id ?? null,
                    lenderBankName: fundingSource === PaymentFundingSource.DIRECT_DISBURSEMENT ? dto.lenderBankName?.trim() || null : null,
                    creditFacilityRef: fundingSource === PaymentFundingSource.DIRECT_DISBURSEMENT ? dto.creditFacilityRef?.trim() || null : null,
                    disbursementNo: fundingSource === PaymentFundingSource.DIRECT_DISBURSEMENT ? dto.disbursementNo?.trim() || null : null,
                    amountVnd: amount,
                    paidAt: new Date(dto.paidAt),
                    proofFileUrl: dto.proofFileUrl?.trim() || null,
                    proofFileName: dto.proofFileName?.trim() || null,
                    note: dto.note?.trim() || null,
                    createdById: actorId ?? null,
                },
            })
            const newRemaining = remainingAmount.minus(amount)
            const updated = await tx.generalPaymentRequest.update({
                where: { id },
                data: {
                    status: newRemaining.lessThanOrEqualTo(0) ? GeneralPaymentRequestStatus.PAID : GeneralPaymentRequestStatus.PARTIALLY_PAID,
                    ...(request.status === GeneralPaymentRequestStatus.APPROVED ? { bankCheckedById: actorId ?? null, bankCheckedAt: new Date() } : {}),
                },
            })
            if (afterRecord) await afterRecord(tx, payment)
            if (updated.status === GeneralPaymentRequestStatus.PAID) {
                await notifyInsurancePayment(this.notificationOutbox, updated, 'paid', { round: payment.id }, tx)
            }
            return updated
        })
    }

    /** Sao kê đã có tiền ra mà chưa ai ghi nhận chi: ghi nhận lần chi từ chính dòng sao kê rồi khớp luôn. */
    async recordFromStatement(id: string, bankTransactionId: string, amountVnd: number, note: string | undefined, actorId?: string | null) {
        const transaction = await this.prisma.bankTransaction.findUnique({ where: { id: bankTransactionId } })
        if (!transaction) throw new NotFoundException('BANK_TRANSACTION_NOT_FOUND')
        const d = transaction.txnDate
        const paidAt = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        return this.recordPayment(
            id,
            {
                fundingSource: 'OWN_BANK',
                sourceBankAccountId: transaction.bankAccountId,
                amountVnd,
                paidAt,
                note: note?.trim() || `Ghi nhận từ sao kê${transaction.externalRef ? ` ${transaction.externalRef}` : ''}`,
            } as RecordGeneralPaymentDto,
            actorId,
            (tx, payment) => this.linkInTx(tx, bankTransactionId, payment.id, note, actorId).then(() => undefined),
        )
    }

    /** Hủy hồ sơ chi chưa có lần chi nào. */
    async cancel(id: string, reason: string, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'gpr:' + id}))`
            const request = await tx.generalPaymentRequest.findUnique({ where: { id }, include: { payments: { select: { id: true } } } })
            if (!request) throw new NotFoundException('GENERAL_PAYMENT_REQUEST_NOT_FOUND')
            // Đề nghị sinh từ nghiệp vụ khác (VD bảo hiểm hàng hóa) là của người lập: chỉ họ hủy, ở màn
            // của nghiệp vụ đó. Ở đây (KTT / ngân hàng) chỉ được từ chối hoặc trả lại.
            if (request.sourceType) {
                throw new BadRequestException({
                    code: 'SOURCED_PAYMENT_REQUEST_NOT_CANCELLABLE_HERE',
                    message: 'Đề nghị này do mua hàng/vận hành lập nên chỉ người lập được hủy. Kế toán trưởng dùng "Từ chối", ngân hàng dùng "Trả lại hồ sơ".',
                })
            }
            const closed: GeneralPaymentRequestStatus[] = [
                GeneralPaymentRequestStatus.PAID,
                GeneralPaymentRequestStatus.PARTIALLY_PAID,
                GeneralPaymentRequestStatus.CANCELLED,
            ]
            if (closed.includes(request.status) || request.payments.length) {
                throw new BadRequestException({
                    code: 'GENERAL_PAYMENT_REQUEST_NOT_CANCELLABLE',
                    message: 'Hồ sơ đã có lần chi. Hãy xóa lần chi trước khi hủy hồ sơ.',
                })
            }
            await recordAudit(tx, {
                entityType: 'PAYMENT_REQUEST',
                action: 'GENERAL_PAYMENT_REQUEST_CANCELLED',
                entityId: id,
                entityCode: request.requestNo,
                entityName: request.beneficiaryName,
                actorId,
                summary: auditLine(auditMoney(request.amountVnd), `Lý do: ${reason.trim()}`),
                detail: { status: request.status, amountVnd: request.amountVnd.toString(), reason: reason.trim() },
                request: { method: 'POST', path: `/banking/general-payment-requests/${id}/cancel` },
            })
            const cancelled = await tx.generalPaymentRequest.update({
                where: { id },
                data: { status: GeneralPaymentRequestStatus.CANCELLED, returnedReason: reason.trim() },
            })
            await notifyInsurancePayment(this.notificationOutbox, cancelled, 'cancelled', {}, tx)
            return cancelled
        })
    }

    /** Xóa một lần chi ghi nhận sai. Lần chi đang ghép sao kê thì phải hủy ghép trước. */
    async removePayment(id: string, paymentId: string, reason: string, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'gpr:' + id}))`
            const request = await tx.generalPaymentRequest.findUnique({
                where: { id },
                include: { payments: { include: { reconciliations: { where: { reversedAt: null }, select: { id: true } } } } },
            })
            const payment = request?.payments.find((item) => item.id === paymentId)
            if (!request || !payment) throw new NotFoundException('GENERAL_PAYMENT_NOT_FOUND')
            if (payment.reconciliations.length) {
                throw new BadRequestException({
                    code: 'GENERAL_PAYMENT_RECONCILED',
                    message: 'Lần chi này đang ghép với sao kê. Hãy hủy ghép trước khi xóa.',
                })
            }
            // Bản ghi ghép đã hủy trước đó vẫn trỏ tới lần chi; nội dung của chúng đã nằm trong nhật ký.
            await tx.generalPaymentReconciliation.deleteMany({ where: { paymentId } })
            await tx.generalPaymentRequestPayment.delete({ where: { id: paymentId } })
            await recordAudit(tx, {
                entityType: 'PAYMENT_REQUEST',
                action: 'GENERAL_PAYMENT_REMOVED',
                entityId: id,
                entityCode: request.requestNo,
                entityName: request.beneficiaryName,
                actorId,
                summary: auditLine(
                    `Lần chi ngày ${payment.paidAt.toISOString().slice(8, 10)}/${payment.paidAt.toISOString().slice(5, 7)}/${payment.paidAt.toISOString().slice(0, 4)}`,
                    auditMoney(payment.amountVnd),
                    `Lý do: ${reason.trim()}`,
                ),
                detail: {
                    paymentId,
                    amountVnd: payment.amountVnd.toString(),
                    paidAt: payment.paidAt.toISOString().slice(0, 10),
                    sourceBankAccountId: payment.sourceBankAccountId,
                    fundingSource: payment.fundingSource,
                    proofFileUrl: payment.proofFileUrl,
                    note: payment.note,
                    reason: reason.trim(),
                },
                request: { method: 'POST', path: `/banking/general-payment-requests/${id}/payments/${paymentId}/remove` },
            })
            const paying: GeneralPaymentRequestStatus[] = [GeneralPaymentRequestStatus.PAID, GeneralPaymentRequestStatus.PARTIALLY_PAID]
            if (!paying.includes(request.status)) return request
            return tx.generalPaymentRequest.update({
                where: { id },
                data: {
                    status: request.payments.length > 1 ? GeneralPaymentRequestStatus.PARTIALLY_PAID : GeneralPaymentRequestStatus.BANK_VERIFIED,
                },
            })
        })
    }

    async reconciliationQueue() {
        const [transactions, payments] = await Promise.all([
            this.prisma.bankTransaction.findMany({
                where: {
                    direction: BankTxnDirection.OUT,
                    payableAllocations: { none: { status: 'ACTIVE' } },
                    // Bỏ dòng đã loại (chuyển nội bộ, phí) và dòng đã ghép với Mua TM / bảng kê TERM;
                    // chỉ giữ dòng chưa ghép, hoặc dòng đang ghép dở với chính hồ sơ chi khác.
                    reconciliationStatus: { not: BankTxnReconciliationStatus.IGNORED },
                    OR: [{ matchStatus: BankTxnMatchStatus.UNMATCHED }, { generalPaymentReconciliations: { some: { reversedAt: null } } }],
                    commercialPaymentReconciliations: { none: { reversedAt: null } },
                },
                select: {
                    id: true, bankAccountId: true, txnDate: true, amount: true,
                    description: true, counterpartyName: true, counterpartyAcc: true, externalRef: true,
                    bankAccount: { select: { bankCode: true, accountNo: true } },
                    generalPaymentReconciliations: { where: { reversedAt: null }, include: { payment: { select: { amountVnd: true } } } },
                },
                orderBy: { txnDate: 'desc' },
                take: 50,
            }),
            this.prisma.generalPaymentRequestPayment.findMany({
                where: {
                    fundingSource: PaymentFundingSource.OWN_BANK,
                    reconciliations: { none: { reversedAt: null } },
                },
                include: {
                    paymentRequest: { select: { requestNo: true, beneficiaryName: true, content: true, status: true } },
                    sourceBankAccount: { select: { bankCode: true, accountNo: true } },
                },
                orderBy: { paidAt: 'desc' },
                take: 100,
            }),
        ])
        return transactions.map((transaction) => {
            const allocatedAmount = transaction.generalPaymentReconciliations.reduce((sum, item) => sum.plus(item.payment.amountVnd), new Prisma.Decimal(0))
            const remainingAmount = new Prisma.Decimal(transaction.amount).minus(allocatedAmount)
            const candidates = payments
                .filter((payment) =>
                    payment.sourceBankAccountId === transaction.bankAccountId
                    && new Prisma.Decimal(payment.amountVnd).lessThanOrEqualTo(remainingAmount),
                )
                .map((payment) => ({
                    paymentId: payment.id,
                    requestNo: payment.paymentRequest.requestNo,
                    beneficiaryName: payment.paymentRequest.beneficiaryName,
                    content: payment.paymentRequest.content,
                    amountVnd: Number(payment.amountVnd),
                    paidAt: payment.paidAt,
                    score: this.reconciliationScore(transaction.description, transaction.counterpartyName, payment.paymentRequest.beneficiaryName, payment.paymentRequest.content),
                }))
                .sort((a, b) => b.score - a.score)
            return { ...transaction, amount: Number(transaction.amount), allocatedAmount: Number(allocatedAmount), remainingAmount: Number(remainingAmount), candidates }
        }).filter((transaction) => transaction.remainingAmount > 0)
    }

    async reconcile(bankTransactionId: string, dto: MatchGeneralPaymentReconciliationDto, actorId?: string | null) {
        return this.prisma.$transaction((tx) => this.linkInTx(tx, bankTransactionId, dto.paymentId, dto.note, actorId))
    }

    private async linkInTx(tx: Prisma.TransactionClient, bankTransactionId: string, paymentId: string, note: string | undefined, actorId?: string | null) {
        // Cùng khóa với ghép Mua TM / bảng kê TERM: một dòng sao kê không bị hai người ghép cùng lúc.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'bank:' + bankTransactionId}))`
        const [transaction, payment] = await Promise.all([
            tx.bankTransaction.findUnique({
                where: { id: bankTransactionId },
                include: { payableAllocations: { where: { status: 'ACTIVE' } }, generalPaymentReconciliations: { where: { reversedAt: null }, include: { payment: { select: { amountVnd: true } } } }, },
            }),
            tx.generalPaymentRequestPayment.findUnique({ where: { id: paymentId }, include: { reconciliations: { where: { reversedAt: null } } } }),
        ])
        if (!transaction) throw new NotFoundException('BANK_TRANSACTION_NOT_FOUND')
        if (!payment) throw new NotFoundException('GENERAL_PAYMENT_NOT_FOUND')
        if (transaction.direction !== BankTxnDirection.OUT || transaction.payableAllocations.length) throw new BadRequestException('BANK_TRANSACTION_NOT_AVAILABLE_FOR_GENERAL_RECONCILIATION')
        if (transaction.reconciliationStatus === BankTxnReconciliationStatus.IGNORED) {
            throw new BadRequestException({ code: 'BANK_TRANSACTION_IGNORED', message: 'Giao dịch này đã được bỏ qua.' })
        }
        if (payment.fundingSource !== PaymentFundingSource.OWN_BANK || payment.reconciliations.length) throw new BadRequestException('GENERAL_PAYMENT_NOT_AVAILABLE_FOR_RECONCILIATION')
        if (payment.sourceBankAccountId !== transaction.bankAccountId) throw new BadRequestException('GENERAL_PAYMENT_BANK_ACCOUNT_MISMATCH')
        // Phần đã ghép tính cả Mua TM và bảng kê TERM, không chỉ riêng hồ sơ chi khác.
        const allocatedAmount = await this.commercialReconciliation.matchedAmountOf(tx, bankTransactionId)
        const remainingAmount = new Prisma.Decimal(transaction.amount).minus(allocatedAmount)
        if (new Prisma.Decimal(payment.amountVnd).greaterThan(remainingAmount)) throw new BadRequestException('GENERAL_PAYMENT_AMOUNT_EXCEEDS_TRANSACTION_REMAINING')
        const reconciliation = await tx.generalPaymentReconciliation.create({ data: { bankTransactionId, paymentId: payment.id, reconciledById: actorId ?? null, note: note?.trim() || null } })
        await recordAudit(tx, {
            entityType: 'BANK_RECONCILIATION',
            action: 'GENERAL_PAYMENT_RECONCILED',
            entityId: reconciliation.id,
            actorId,
            summary: auditLine(auditMoney(payment.amountVnd), transaction.description && `Sao kê: ${transaction.description.slice(0, 80)}`),
            detail: { bankTransactionId, paymentId: payment.id, amountVnd: payment.amountVnd.toString() },
            request: { method: 'POST', path: `/banking/general-payment-requests/reconciliation/${bankTransactionId}` },
        })
        const totalAllocated = allocatedAmount.plus(payment.amountVnd)
        return tx.bankTransaction.update({
            where: { id: bankTransactionId },
            data: { matchStatus: totalAllocated.greaterThanOrEqualTo(transaction.amount) ? BankTxnMatchStatus.MANUAL_MATCHED : BankTxnMatchStatus.PARTIAL_MATCHED, reconciliationStatus: totalAllocated.greaterThanOrEqualTo(transaction.amount) ? BankTxnReconciliationStatus.ALLOCATED : BankTxnReconciliationStatus.PARTIALLY_ALLOCATED, isConfirmed: true, confirmedAt: new Date(), confirmedBy: actorId ?? null },
        })
    }

    async recentReconciliations() {
        return this.prisma.generalPaymentReconciliation.findMany({
            where: { reversedAt: null },
            include: {
                bankTransaction: { select: { txnDate: true, amount: true, description: true } },
                payment: { include: { paymentRequest: { select: { requestNo: true, beneficiaryName: true } } } },
            },
            orderBy: { reconciledAt: 'desc' },
            take: 30,
        })
    }

    async reverseReconciliation(id: string, dto: ReverseGeneralPaymentReconciliationDto, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const reconciliation = await tx.generalPaymentReconciliation.findUnique({ where: { id }, include: { bankTransaction: true, payment: true } })
            if (!reconciliation) throw new NotFoundException('GENERAL_PAYMENT_RECONCILIATION_NOT_FOUND')
            if (reconciliation.reversedAt) throw new BadRequestException('GENERAL_PAYMENT_RECONCILIATION_ALREADY_REVERSED')
            const updated = await tx.generalPaymentReconciliation.update({ where: { id }, data: { reversedAt: new Date(), reversedById: actorId ?? null, reversalReason: dto.reason.trim() } })
            // Dòng sao kê có thể còn ghép với Mua TM / bảng kê TERM: chỉ về "chưa ghép" khi không còn gì.
            const allocatedAmount = await this.commercialReconciliation.matchedAmountOf(tx, reconciliation.bankTransactionId)
            await tx.bankTransaction.update({
                where: { id: reconciliation.bankTransactionId },
                data: {
                    matchStatus: allocatedAmount.isZero() ? BankTxnMatchStatus.UNMATCHED : BankTxnMatchStatus.PARTIAL_MATCHED,
                    reconciliationStatus: allocatedAmount.isZero() ? BankTxnReconciliationStatus.PENDING : BankTxnReconciliationStatus.PARTIALLY_ALLOCATED,
                    isConfirmed: !allocatedAmount.isZero(),
                    confirmedAt: allocatedAmount.isZero() ? null : reconciliation.bankTransaction.confirmedAt,
                    confirmedBy: allocatedAmount.isZero() ? null : reconciliation.bankTransaction.confirmedBy,
                },
            })
            await recordAudit(tx, {
                entityType: 'BANK_RECONCILIATION',
                action: 'GENERAL_PAYMENT_RECONCILIATION_REVERSED',
                entityId: reconciliation.id,
                actorId,
                summary: auditLine(auditMoney(reconciliation.payment.amountVnd), updated.reversalReason && `Lý do: ${updated.reversalReason}`),
                detail: {
                    bankTransactionId: reconciliation.bankTransactionId,
                    paymentId: reconciliation.paymentId,
                    amountVnd: reconciliation.payment.amountVnd.toString(),
                    reversalReason: updated.reversalReason,
                },
                request: { method: 'POST', path: `/banking/general-payment-requests/reconciliation/${id}/reverse` },
            })
            return updated
        })
    }

    private reconciliationScore(description: string, counterpartyName: string | null, beneficiaryName: string, content: string) {
        const text = `${description} ${counterpartyName ?? ''}`.toLocaleLowerCase('vi')
        const tokens = `${beneficiaryName} ${content}`.toLocaleLowerCase('vi').split(/\s+/).filter((x) => x.length >= 3)
        return tokens.reduce((score, token) => score + (text.includes(token) ? 10 : 0), 50)
    }

    /** Chuyển trạng thái có điều kiện; hồ sơ đã bị người khác xử lý trước thì báo rõ thay vì lỗi chung. */
    private async transition(args: Prisma.GeneralPaymentRequestUpdateArgs) {
        try {
            return await this.prisma.generalPaymentRequest.update(args)
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
                throw new BadRequestException({
                    code: 'GENERAL_PAYMENT_REQUEST_CHANGED',
                    message: 'Hồ sơ vừa được xử lý ở nơi khác. Tải lại để xem trạng thái mới.',
                })
            }
            throw error
        }
    }

    private async find(id: string) {
        const request = await this.prisma.generalPaymentRequest.findUnique({ where: { id } })
        if (!request) throw new NotFoundException('GENERAL_PAYMENT_REQUEST_NOT_FOUND')
        return request
    }
}
