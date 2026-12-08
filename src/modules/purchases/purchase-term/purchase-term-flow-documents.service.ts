import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
    BankTxnDirection,
    BankTxnMatchStatus,
    BankTxnReconciliationStatus,
    Prisma,
    PricingStageType,
    PurchaseBizType,
    PurchaseOrderStatus,
    TermBankInstructionStatus,
    TermOrderDocumentStatus,
    TermPaymentRequestStatus,
    TermPaymentBatchItemStatus,
    TermSettlementAdjustmentStatus,
    TermSettlementAdjustmentType,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { PaymentPlansService } from 'src/modules/purchases/commercial-payments/payment-plans.service'
import { REQUEST_OPEN_STATUS } from 'src/modules/purchases/commercial-payments/payment-request-status'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { PURCHASE_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import {
    CreateTermBankInstructionDto,
    CreateTermPaymentRequestDto,
    CreateTermSettlementAdjustmentDto,
    MatchTermBankInstructionDto,
    RecordTermSettlementRefundDto,
} from './dto/term-flow-documents.dto'

@Injectable()
export class PurchaseTermFlowDocumentsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly paymentPlans: PaymentPlansService,
        private readonly notificationOutbox: NotificationOutboxService,
    ) {}

    /**
     * Khoản NCC phải hoàn theo quyết toán: ngân hàng có việc "Ghi nhận NCC hoàn tiền" (theo dõi tiền về);
     * ghi nhận xong thì đóng việc và báo người lập đơn; hủy phiếu thì chỉ đóng việc.
     */
    private async notifyRefund(
        tx: Prisma.TransactionClient,
        kind: 'expected' | 'received' | 'closed',
        adjustment: { id: string; purchaseOrderId: string; amountVnd: Prisma.Decimal | number | null },
        actorId?: string | null,
    ) {
        const order = await tx.purchaseOrder.findUnique({ where: { id: adjustment.purchaseOrderId }, select: { orderNo: true, createdById: true } })
        const eventType =
            kind === 'expected' ? PURCHASE_NOTIFICATION_EVENTS.SETTLEMENT_REFUND_EXPECTED : PURCHASE_NOTIFICATION_EVENTS.SETTLEMENT_REFUND_RECEIVED
        await this.notificationOutbox.emit(
            {
                eventType,
                aggregateType: 'TERM_SETTLEMENT_ADJUSTMENT',
                aggregateId: adjustment.id,
                dedupeKey: `${eventType}:${adjustment.id}:${kind}:${Date.now()}`,
                payload: {
                    entityType: 'TERM_PURCHASE',
                    entityId: adjustment.purchaseOrderId,
                    workItemSourceType: 'TERM_SETTLEMENT_ADJUSTMENT',
                    workItemSourceId: adjustment.id,
                    orderNo: order?.orderNo ?? '',
                    amountText: `${Math.round(Number(adjustment.amountVnd ?? 0)).toLocaleString('vi-VN')} đ`,
                    ...(kind === 'expected'
                        ? {
                              actionRequired: true,
                              recipientPermissionCodes: [PERMISSIONS.banking.update],
                              actionPermissionCodes: [PERMISSIONS.banking.update],
                          }
                        : {
                              resolvedActions: ['RECORD_SUPPLIER_REFUND'],
                              silent: kind === 'closed',
                              recipientUserIds: order?.createdById ? [order.createdById] : [],
                          }),
                    excludeUserIds: actorId ? [actorId] : [],
                },
            },
            tx,
        )
    }

    private toDate(value?: string | null): Date {
        return value ? new Date(`${value}T00:00:00.000Z`) : new Date()
    }

    private async getEditableOrder(purchaseOrderId: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: {
                id: purchaseOrderId,
                bizType: PurchaseBizType.TERM,
            },
            include: {
                supplier: true,
                termOrderDocuments: {
                    include: { lines: true },
                    orderBy: { createdAt: 'desc' },
                },
                termPaymentRequests: {
                    orderBy: { createdAt: 'desc' },
                },
                pricingRuns: {
                    include: {
                        stages: true,
                    },
                    orderBy: { createdAt: 'desc' },
                },
            },
        })

        if (!order) {
            throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
        }

        if (order.status === PurchaseOrderStatus.CANCELLED || order.status === PurchaseOrderStatus.COMPLETED) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_NOT_EDITABLE')
        }

        return order
    }

    async createPaymentRequest(purchaseOrderId: string, dto: CreateTermPaymentRequestDto) {
        const order = await this.getEditableOrder(purchaseOrderId)
        const document = order.termOrderDocuments.find((x) => x.status === TermOrderDocumentStatus.ACTIVE)

        if (!document) {
            throw new BadRequestException('TERM_ORDER_DOCUMENT_REQUIRED')
        }

        const existing = order.termPaymentRequests.find((x) => x.status !== TermPaymentRequestStatus.CANCELLED)
        if (existing) {
            return existing
        }

        return this.prisma.$transaction(async (tx) => {
            const request = await tx.purchaseTermPaymentRequest.create({
                data: {
                    purchaseOrderId,
                    orderDocumentId: document.id,
                    sourcePricingStageId: document.sourcePricingStageId,
                    requestNo: dto.requestNo?.trim() || `${order.orderNo}-DNTT`,
                    requestDate: this.toDate(dto.requestDate),
                    supplierName: order.supplier?.name || document.supplierName,
                    content: dto.content?.trim() || `Đề nghị thanh toán đơn đặt hàng ${document.documentNo}`,
                    amountVnd: new Prisma.Decimal(dto.amountVnd ?? document.totalAmountVnd ?? 0),
                    currency: 'VND',
                    paymentDeadline: dto.paymentDeadline ? this.toDate(dto.paymentDeadline) : null,
                    // Gửi là chờ chi ngay: ngân hàng lập kế hoạch cho GĐ biết dòng tiền nhưng không chặn bảng kê / khớp sao kê.
                    status: REQUEST_OPEN_STATUS,
                    note: dto.note?.trim() || null,
                },
            })
            await this.paymentPlans.notifyRequestSent(tx, request.id)
            return request
        })
    }

    async createBankInstruction(purchaseOrderId: string, dto: CreateTermBankInstructionDto) {
        const order = await this.getEditableOrder(purchaseOrderId)
        const paymentRequest =
            (dto.paymentRequestId
                ? order.termPaymentRequests.find((x) => x.id === dto.paymentRequestId && x.status !== TermPaymentRequestStatus.CANCELLED)
                : order.termPaymentRequests.find((x) => x.status !== TermPaymentRequestStatus.CANCELLED)) ?? null

        if (!paymentRequest) {
            throw new BadRequestException('TERM_PAYMENT_REQUEST_REQUIRED')
        }

        return this.prisma.purchaseTermBankInstruction.create({
            data: {
                purchaseOrderId,
                paymentRequestId: paymentRequest.id,
                instructionNo: dto.instructionNo?.trim() || null,
                instructionDate: dto.instructionDate ? this.toDate(dto.instructionDate) : new Date(),
                amountVnd: new Prisma.Decimal(dto.amountVnd ?? paymentRequest.amountVnd ?? 0),
                beneficiaryName: dto.beneficiaryName?.trim() || order.supplier?.name || null,
                beneficiaryBankAccount: dto.beneficiaryBankAccount?.trim() || null,
                beneficiaryBankName: dto.beneficiaryBankName?.trim() || null,
                content: dto.content?.trim() || `Thanh toán ${paymentRequest.requestNo}`,
                status: dto.status ?? TermBankInstructionStatus.SENT,
                note: dto.note?.trim() || null,
            },
        })
    }

    async matchBankInstruction(purchaseOrderId: string, instructionId: string, dto: MatchTermBankInstructionDto) {
        const instruction = await this.prisma.purchaseTermBankInstruction.findFirst({
            where: {
                id: instructionId,
                purchaseOrderId,
                status: {
                    not: TermBankInstructionStatus.CANCELLED,
                },
            },
        })

        if (!instruction) {
            throw new NotFoundException('TERM_BANK_INSTRUCTION_NOT_FOUND')
        }

        return this.prisma.purchaseTermBankInstruction.update({
            where: { id: instructionId },
            data: {
                bankTransactionId: dto.bankTransactionId ?? instruction.bankTransactionId,
                status: TermBankInstructionStatus.MATCHED,
                note: dto.note?.trim() || instruction.note,
            },
        })
    }

    /*
     * Quyết toán TERM (mục 15–17 bộ hồ sơ). Mỗi hồ sơ có một phiếu đang dùng:
     *   Nháp (tính lại được) → Chốt → tiền chốt:
     *     - Trả thêm: khi chốt tạo đề nghị thanh toán bổ sung; tiền đi qua bảng kê như thường.
     *     - NCC hoàn: ghi nhận khi tiền về (ghép dòng sao kê tiền vào, hoặc ghi tay khi bù trừ).
     *     - Không chênh lệch: chốt là xong.
     * "Đã trả" = tiền ngân hàng đã chi trên bảng kê (gồm cả đợt trả thêm) − tiền NCC đã hoàn.
     */
    private async settlementNumbers(
        db: Prisma.TransactionClient | PrismaService,
        purchaseOrderId: string,
        finalStage: { totalAmountVnd: Prisma.Decimal | null; temporaryAmountVnd?: Prisma.Decimal | null },
    ) {
        const batchItems = await db.termPaymentBatchItem.findMany({
            where: { purchaseOrderId, status: { notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED] } },
            select: { amountVnd: true, paidAmountVnd: true, status: true },
        })
        const bankPaid = batchItems.reduce((sum, item) => {
            const paidAmount = Number(item.paidAmountVnd ?? 0)
            return sum + (paidAmount === 0 && item.status === TermPaymentBatchItemStatus.PAID ? Number(item.amountVnd ?? 0) : paidAmount)
        }, 0)
        const refunds = await db.purchaseTermSettlementAdjustment.findMany({
            where: { purchaseOrderId, status: TermSettlementAdjustmentStatus.CONFIRMED, adjustmentType: TermSettlementAdjustmentType.REFUND },
            select: { receivedAmountVnd: true },
        })
        const refunded = refunds.reduce((sum, item) => sum + Number(item.receivedAmountVnd ?? 0), 0)
        const finalAmount = Number(finalStage.totalAmountVnd ?? finalStage.temporaryAmountVnd ?? 0)
        const netPaid = bankPaid - refunded
        return { finalAmount, bankPaid, refunded, netPaid, diff: Math.round(finalAmount - netPaid) }
    }

    /**
     * Quyết toán sau khi ngân hàng chi xong: còn đề nghị đang chạy thì "đã trả" chưa đủ,
     * phiếu sẽ ra số trả thêm trùng với đề nghị đó.
     */
    private assertPaymentsSettled(order: { termPaymentRequests: { requestNo: string; status: TermPaymentRequestStatus }[] }) {
        const done: TermPaymentRequestStatus[] = [TermPaymentRequestStatus.PAID, TermPaymentRequestStatus.CANCELLED, TermPaymentRequestStatus.DIRECTOR_REJECTED]
        const running = order.termPaymentRequests.filter((request) => !done.includes(request.status))
        if (running.length) {
            throw new BadRequestException({
                code: 'TERM_SETTLEMENT_PAYMENT_RUNNING',
                message: `Đề nghị ${running.map((x) => x.requestNo).join(', ')} chưa chi xong. Chờ ngân hàng chi xong (hoặc hủy đề nghị) rồi mới quyết toán.`,
            })
        }
    }

    private settlementType(diff: number) {
        if (Math.abs(diff) < 1) return TermSettlementAdjustmentType.NO_ADJUSTMENT
        return diff > 0 ? TermSettlementAdjustmentType.ADDITIONAL_PAYMENT : TermSettlementAdjustmentType.REFUND
    }

    private finalStageOf<T extends { stageType: PricingStageType }>(order: { pricingRuns: { stages: T[] }[] }): T {
        const finalStage = order.pricingRuns.flatMap((run) => run.stages).find((stage) => stage.stageType === PricingStageType.FINAL)
        if (!finalStage) {
            throw new BadRequestException({ code: 'TERM_FINAL_PRICING_REQUIRED', message: 'Cần có bảng giá chính thức trước khi quyết toán.' })
        }
        return finalStage
    }

    /** Lập phiếu quyết toán, hoặc tính lại phiếu nháp đang có (không tạo thêm). */
    async createSettlementAdjustment(purchaseOrderId: string, dto: CreateTermSettlementAdjustmentDto) {
        const order = await this.getEditableOrder(purchaseOrderId)
        const finalStage = this.finalStageOf(order)
        this.assertPaymentsSettled(order)

        return this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'term-settlement:' + purchaseOrderId}))`
            const existing = await tx.purchaseTermSettlementAdjustment.findMany({
                where: { purchaseOrderId, status: { not: TermSettlementAdjustmentStatus.CANCELLED } },
                orderBy: { createdAt: 'asc' },
            })
            if (existing.some((x) => x.status === TermSettlementAdjustmentStatus.CONFIRMED)) {
                throw new BadRequestException({
                    code: 'TERM_SETTLEMENT_ALREADY_CONFIRMED',
                    message: 'Hồ sơ đã chốt quyết toán. Muốn lập lại thì hủy phiếu đã chốt trước.',
                })
            }

            const numbers = await this.settlementNumbers(tx, purchaseOrderId, finalStage)
            const adjustmentType = dto.adjustmentType ?? this.settlementType(numbers.diff)
            const amount = adjustmentType === TermSettlementAdjustmentType.NO_ADJUSTMENT ? 0 : Math.abs(dto.amountVnd ?? numbers.diff)
            const data = {
                finalPricingStageId: finalStage.id,
                adjustmentType,
                amountVnd: new Prisma.Decimal(Math.round(amount)),
                finalAmountVnd: new Prisma.Decimal(numbers.finalAmount),
                paidAmountVnd: new Prisma.Decimal(numbers.netPaid),
                settlementDate: new Date(),
                reason: dto.reason?.trim() || null,
                note: dto.note?.trim() || null,
            }

            const drafts = existing.filter((x) => x.status === TermSettlementAdjustmentStatus.DRAFT)
            if (drafts.length) {
                if (drafts.length > 1) {
                    await tx.purchaseTermSettlementAdjustment.updateMany({
                        where: { id: { in: drafts.slice(1).map((x) => x.id) } },
                        data: { status: TermSettlementAdjustmentStatus.CANCELLED },
                    })
                }
                return tx.purchaseTermSettlementAdjustment.update({
                    where: { id: drafts[0].id },
                    data: { ...data, documentNo: drafts[0].documentNo ?? `${order.orderNo}-BBQT` },
                })
            }
            const count = await tx.purchaseTermSettlementAdjustment.count({
                where: { purchaseOrderId, documentNo: { not: null } },
            })
            return tx.purchaseTermSettlementAdjustment.create({
                data: {
                    ...data,
                    purchaseOrderId,
                    documentNo: `${order.orderNo}-BBQT${count ? `-${count + 1}` : ''}`,
                    status: TermSettlementAdjustmentStatus.DRAFT,
                },
            })
        })
    }

    private async getSettlement(purchaseOrderId: string, id: string) {
        const adjustment = await this.prisma.purchaseTermSettlementAdjustment.findFirst({
            where: { id, purchaseOrderId },
            include: { paymentRequest: { include: { batchItems: true } } },
        })
        if (!adjustment || adjustment.status === TermSettlementAdjustmentStatus.CANCELLED) {
            throw new NotFoundException({ code: 'TERM_SETTLEMENT_NOT_FOUND', message: 'Không tìm thấy phiếu quyết toán.' })
        }
        return adjustment
    }

    /** Chốt quyết toán. Trả thêm thì tạo luôn đề nghị thanh toán bổ sung gửi ngân hàng lập kế hoạch. */
    async confirmSettlement(purchaseOrderId: string, id: string, actorId?: string | null) {
        const order = await this.getEditableOrder(purchaseOrderId)
        const adjustment = await this.getSettlement(purchaseOrderId, id)
        if (adjustment.status !== TermSettlementAdjustmentStatus.DRAFT) {
            throw new BadRequestException({ code: 'TERM_SETTLEMENT_NOT_DRAFT', message: 'Phiếu này đã chốt.' })
        }
        const finalStage = this.finalStageOf(order)
        this.assertPaymentsSettled(order)

        return this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'term-settlement:' + purchaseOrderId}))`
            // Số có thể đã đổi từ lúc lập nháp (ngân hàng vừa chi thêm, giá chính thức sửa): bắt tính lại.
            const numbers = await this.settlementNumbers(tx, purchaseOrderId, finalStage)
            const stale =
                adjustment.finalPricingStageId !== finalStage.id ||
                Math.abs(Number(adjustment.finalAmountVnd ?? -1) - numbers.finalAmount) >= 1 ||
                Math.abs(Number(adjustment.paidAmountVnd ?? -1) - numbers.netPaid) >= 1
            if (stale) {
                throw new BadRequestException({
                    code: 'TERM_SETTLEMENT_STALE',
                    message: 'Số tiền đã thay đổi từ lúc lập phiếu. Bấm "Tính lại" rồi chốt.',
                })
            }

            let paymentRequestId: string | null = null
            if (adjustment.adjustmentType === TermSettlementAdjustmentType.ADDITIONAL_PAYMENT) {
                const previous = order.termPaymentRequests.find((x) => x.status !== TermPaymentRequestStatus.CANCELLED)
                const request = await tx.purchaseTermPaymentRequest.create({
                    data: {
                        purchaseOrderId,
                        orderDocumentId: previous?.orderDocumentId ?? null,
                        sourcePricingStageId: finalStage.id,
                        beneficiaryBankAccountId: previous?.beneficiaryBankAccountId ?? null,
                        beneficiaryAccountNo: previous?.beneficiaryAccountNo ?? null,
                        beneficiaryAccountName: previous?.beneficiaryAccountName ?? null,
                        beneficiaryBankName: previous?.beneficiaryBankName ?? null,
                        requestNo: `${order.orderNo}-DNTT-QT`,
                        requestDate: new Date(),
                        supplierName: order.supplier?.name || previous?.supplierName || '',
                        content: `Thanh toán bổ sung theo biên bản quyết toán ${adjustment.documentNo ?? ''}`.trim(),
                        amountVnd: adjustment.amountVnd,
                        currency: 'VND',
                        status: REQUEST_OPEN_STATUS,
                        note: 'Tạo tự động khi chốt quyết toán',
                    },
                })
                await this.paymentPlans.notifyRequestSent(tx, request.id)
                paymentRequestId = request.id
            }

            const confirmed = await tx.purchaseTermSettlementAdjustment.update({
                where: { id },
                data: {
                    status: TermSettlementAdjustmentStatus.CONFIRMED,
                    confirmedAt: new Date(),
                    confirmedById: actorId ?? null,
                    paymentRequestId,
                },
            })
            if (confirmed.adjustmentType === TermSettlementAdjustmentType.REFUND && Number(confirmed.amountVnd) > 0) {
                await this.notifyRefund(tx, 'expected', confirmed, actorId)
            }
            return confirmed
        })
    }

    /** Hủy phiếu. Không cho hủy khi tiền chốt đã đi/đã về. */
    async cancelSettlement(purchaseOrderId: string, id: string) {
        const adjustment = await this.getSettlement(purchaseOrderId, id)
        if (adjustment.receivedAt || adjustment.bankTransactionId) {
            throw new BadRequestException({
                code: 'TERM_SETTLEMENT_REFUND_RECEIVED',
                message: 'Đã ghi nhận NCC hoàn tiền. Bỏ ghi nhận trước khi hủy phiếu.',
            })
        }
        const request = adjustment.paymentRequest
        const requestMoving = request?.batchItems.some(
            (item) => item.status !== TermPaymentBatchItemStatus.CANCELLED && item.status !== TermPaymentBatchItemStatus.FAILED,
        )
        if (request && requestMoving) {
            throw new BadRequestException({
                code: 'TERM_SETTLEMENT_PAYMENT_IN_BATCH',
                message: `Đề nghị trả thêm ${request.requestNo} đã vào bảng kê ngân hàng, không hủy được quyết toán.`,
            })
        }
        return this.prisma.$transaction(async (tx) => {
            if (request && request.status !== TermPaymentRequestStatus.CANCELLED) {
                await tx.purchaseTermPaymentRequest.update({
                    where: { id: request.id },
                    data: { status: TermPaymentRequestStatus.CANCELLED, note: 'Hủy theo phiếu quyết toán' },
                })
            }
            const cancelled = await tx.purchaseTermSettlementAdjustment.update({
                where: { id },
                data: { status: TermSettlementAdjustmentStatus.CANCELLED },
            })
            if (adjustment.adjustmentType === TermSettlementAdjustmentType.REFUND) await this.notifyRefund(tx, 'closed', cancelled)
            return cancelled
        })
    }

    /** Dòng sao kê tiền vào chưa xử lý, gần số NCC phải hoàn nhất lên đầu. */
    async settlementRefundCandidates(purchaseOrderId: string, id: string) {
        const adjustment = await this.getSettlement(purchaseOrderId, id)
        const since = new Date((adjustment.settlementDate ?? adjustment.createdAt).getTime() - 30 * 86400000)
        const rows = await this.prisma.bankTransaction.findMany({
            where: {
                direction: BankTxnDirection.IN,
                matchStatus: BankTxnMatchStatus.UNMATCHED,
                isConfirmed: false,
                txnDate: { gte: since },
            },
            select: {
                id: true,
                txnDate: true,
                amount: true,
                description: true,
                counterpartyName: true,
                bankAccount: { select: { accountNo: true, bankCode: true } },
            },
            orderBy: { txnDate: 'desc' },
            take: 500,
        })
        const expected = Number(adjustment.amountVnd)
        return rows
            .map((row) => ({
                id: row.id,
                txnDate: row.txnDate,
                amountVnd: Number(row.amount),
                description: row.description,
                counterpartyName: row.counterpartyName,
                bankAccount: [row.bankAccount?.bankCode, row.bankAccount?.accountNo].filter(Boolean).join(' · '),
                exact: Math.abs(Number(row.amount) - expected) < 1,
            }))
            .sort((a, b) => Math.abs(a.amountVnd - expected) - Math.abs(b.amountVnd - expected))
            .slice(0, 20)
    }

    /** Ghi nhận NCC đã hoàn tiền: ghép dòng sao kê, hoặc ghi tay (bù trừ sang đơn khác...). */
    async recordSettlementRefund(purchaseOrderId: string, id: string, dto: RecordTermSettlementRefundDto, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'term-settlement:' + purchaseOrderId}))`
            const adjustment = await tx.purchaseTermSettlementAdjustment.findFirst({ where: { id, purchaseOrderId } })
            if (
                !adjustment ||
                adjustment.status !== TermSettlementAdjustmentStatus.CONFIRMED ||
                adjustment.adjustmentType !== TermSettlementAdjustmentType.REFUND
            ) {
                throw new BadRequestException({ code: 'TERM_SETTLEMENT_NOT_REFUND', message: 'Chỉ ghi nhận hoàn tiền cho phiếu NCC hoàn đã chốt.' })
            }
            if (adjustment.receivedAt) {
                throw new BadRequestException({ code: 'TERM_SETTLEMENT_REFUND_RECEIVED', message: 'Phiếu này đã ghi nhận hoàn tiền.' })
            }

            if (dto.bankTransactionId) {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'bank:' + dto.bankTransactionId}))`
                const txn = await tx.bankTransaction.findUnique({ where: { id: dto.bankTransactionId } })
                if (!txn) throw new NotFoundException('BANK_TRANSACTION_NOT_FOUND')
                if (txn.direction !== BankTxnDirection.IN) {
                    throw new BadRequestException({ code: 'ONLY_IN_TRANSACTION_SUPPORTED', message: 'Tiền NCC hoàn phải là giao dịch tiền vào.' })
                }
                if (txn.matchStatus !== BankTxnMatchStatus.UNMATCHED || txn.isConfirmed) {
                    throw new BadRequestException({ code: 'BANK_TRANSACTION_ALREADY_MATCHED', message: 'Giao dịch này đã được xử lý.' })
                }
                await tx.bankTransaction.update({
                    where: { id: txn.id },
                    data: {
                        matchStatus: BankTxnMatchStatus.MANUAL_MATCHED,
                        reconciliationStatus: BankTxnReconciliationStatus.ALLOCATED,
                        counterpartyType: 'SUPPLIER',
                        isConfirmed: true,
                        confirmedAt: new Date(),
                        confirmedBy: actorId ?? null,
                        note: txn.note || `NCC hoàn tiền theo ${adjustment.documentNo ?? 'quyết toán TERM'}`,
                    },
                })
                const received = await tx.purchaseTermSettlementAdjustment.update({
                    where: { id },
                    data: {
                        bankTransactionId: txn.id,
                        receivedAmountVnd: txn.amount,
                        receivedAt: txn.txnDate,
                        receivedNote: dto.note?.trim() || null,
                    },
                })
                await this.notifyRefund(tx, 'received', received, actorId)
                return received
            }

            const note = dto.note?.trim()
            if (!note) {
                throw new BadRequestException({
                    code: 'TERM_SETTLEMENT_REFUND_NOTE_REQUIRED',
                    message: 'Không chọn dòng sao kê thì ghi rõ cách NCC hoàn (ví dụ bù trừ sang đơn nào).',
                })
            }
            const received = await tx.purchaseTermSettlementAdjustment.update({
                where: { id },
                data: {
                    receivedAmountVnd: new Prisma.Decimal(dto.amountVnd ?? Number(adjustment.amountVnd)),
                    receivedAt: this.toDate(dto.receivedAt),
                    receivedNote: note,
                },
            })
            await this.notifyRefund(tx, 'received', received, actorId)
            return received
        })
    }

    /** Bỏ ghi nhận hoàn tiền (ghép nhầm dòng sao kê). */
    async unrecordSettlementRefund(purchaseOrderId: string, id: string) {
        return this.prisma.$transaction(async (tx) => {
            const adjustment = await tx.purchaseTermSettlementAdjustment.findFirst({ where: { id, purchaseOrderId } })
            if (!adjustment?.receivedAt) {
                throw new BadRequestException({ code: 'TERM_SETTLEMENT_REFUND_NOT_RECEIVED', message: 'Phiếu chưa ghi nhận hoàn tiền.' })
            }
            if (adjustment.bankTransactionId) {
                await tx.bankTransaction.update({
                    where: { id: adjustment.bankTransactionId },
                    data: {
                        matchStatus: BankTxnMatchStatus.UNMATCHED,
                        reconciliationStatus: BankTxnReconciliationStatus.PENDING,
                        isConfirmed: false,
                        confirmedAt: null,
                        confirmedBy: null,
                    },
                })
            }
            const reopened = await tx.purchaseTermSettlementAdjustment.update({
                where: { id },
                data: { bankTransactionId: null, receivedAmountVnd: null, receivedAt: null, receivedNote: null },
            })
            // Bỏ ghi nhận (ghép nhầm): tiền NCC hoàn lại thành việc đang chờ của ngân hàng.
            await this.notifyRefund(tx, 'expected', reopened)
            return reopened
        })
    }
}
