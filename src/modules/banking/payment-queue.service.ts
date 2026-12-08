import { Injectable } from '@nestjs/common'
import {
    GeneralPaymentRequestStatus,
    PaymentFundingSource,
    PaymentPlanStatus,
    Prisma,
    PurchaseBizType,
    PurchaseOrderType,
    TermPaymentBatchFileType,
    TermPaymentBatchItemStatus,
    TermPaymentBatchStatus,
    TermPaymentRequestStatus,
} from '@prisma/client'
import { PrismaService } from '../../infra/prisma/prisma.service'

/**
 * Hàng đợi chi tiền của ngân hàng: gộp đề nghị thanh toán mua TM lô / TM lẻ / TERM và hồ sơ chi
 * khác về một danh sách, mỗi dòng là MỘT ĐỢT CHI (một đợt của kế hoạch thanh toán, hoặc cả đề nghị
 * khi chưa có kế hoạch). Bước của dòng đọc thẳng từ chứng từ:
 *
 *   PLAN      ngân hàng lập (lại) kế hoạch          APPROVAL  chờ giám đốc duyệt
 *   PAY       đã duyệt, còn tiền chưa chi           MATCH     đã chi, chưa khớp sao kê
 *   RETURNED  trả lại mua hàng / bị từ chối         DONE      đã chi và khớp đủ
 *
 * Một đợt có thể vừa còn tiền chưa chi vừa có phần đã chi chưa khớp, nên `stages` là mảng.
 */

export type QueueSource = 'TM_LOT' | 'TM_RETAIL' | 'TERM' | 'GENERAL'
export type QueueStage = 'PLAN' | 'APPROVAL' | 'PAY' | 'MATCH' | 'RETURNED' | 'DONE'

export type PaymentQueueRow = {
    key: string
    source: QueueSource
    stages: QueueStage[]
    requestId: string
    requestNo: string
    requestDate: Date
    requestStatus: string
    purchaseOrderId: string | null
    orderNo: string | null
    partyCode: string | null
    partyName: string
    lineId: string | null
    lineNo: number | null
    lineCount: number | null
    dueDate: Date | null
    paymentDeadline: Date | null
    amount: number
    paidAmount: number
    remainingAmount: number
    unmatchedAmount: number
    method: string | null
    sourceAccount: { id: string; bankCode: string; accountNo: string } | null
    beneficiary: { bankName: string | null; accountNo: string | null } | null
    batch: { id: string; batchNo: string; status: string; hasUnc: boolean; itemId: string; itemStatus: string } | null
    /** Khóa hồ sơ chi dùng khi khớp sao kê (xem OutgoingMatchService). */
    matchKeys: string[]
    content: string | null
    category: string | null
    /** Đề nghị chi khác sinh từ nghiệp vụ khác (VD SHIP_CHARTER_INSURANCE): quyết định ai được duyệt. */
    sourceType?: string | null
    sourceId?: string | null
    note: string | null
    flags: string[]
}

const CLOSED_COMMERCIAL: TermPaymentRequestStatus[] = [TermPaymentRequestStatus.DRAFT, TermPaymentRequestStatus.CANCELLED]
const ACTIVE_ITEM: TermPaymentBatchItemStatus[] = [
    TermPaymentBatchItemStatus.PENDING,
    TermPaymentBatchItemStatus.SENT,
    TermPaymentBatchItemStatus.PARTIALLY_PAID,
    TermPaymentBatchItemStatus.PAID,
]
const DONE_WINDOW_DAYS = 60
const n = (value: Prisma.Decimal.Value | null | undefined) => (value === null || value === undefined ? 0 : Number(value))
const positive = (value: number) => (value > 0.5 ? value : 0)

@Injectable()
export class PaymentQueueService {
    constructor(private readonly prisma: PrismaService) {}

    async list() {
        const doneSince = new Date(Date.now() - DONE_WINDOW_DAYS * 86_400_000)
        const [commercial, general] = await Promise.all([this.commercialRows(doneSince), this.generalRows(doneSince)])
        const rows = [...commercial, ...general].sort((a, b) => {
            const da = (a.dueDate ?? a.requestDate).getTime()
            const db = (b.dueDate ?? b.requestDate).getTime()
            return da - db || a.requestNo.localeCompare(b.requestNo)
        })
        const counts: Record<QueueStage, number> = { PLAN: 0, APPROVAL: 0, PAY: 0, MATCH: 0, RETURNED: 0, DONE: 0 }
        for (const row of rows) for (const stage of row.stages) counts[stage] += 1
        return { rows, counts }
    }

    private async commercialRows(doneSince: Date): Promise<PaymentQueueRow[]> {
        const requests = await this.prisma.purchaseTermPaymentRequest.findMany({
            where: {
                status: { notIn: CLOSED_COMMERCIAL },
                OR: [{ status: { not: TermPaymentRequestStatus.PAID } }, { updatedAt: { gte: doneSince } }],
            },
            include: {
                purchaseOrder: {
                    select: { id: true, orderNo: true, orderType: true, bizType: true, supplier: { select: { code: true, name: true } } },
                },
                payments: {
                    select: {
                        id: true,
                        amountVnd: true,
                        planLineId: true,
                        fundingSource: true,
                        reconciliations: { where: { reversedAt: null }, select: { amountVnd: true } },
                    },
                },
                plan: {
                    include: {
                        lines: {
                            orderBy: [{ sortOrder: 'asc' }, { plannedDate: 'asc' }],
                            include: { bankAccount: { select: { id: true, bankCode: true, accountNo: true } } },
                        },
                    },
                },
                batchItems: {
                    where: { status: { in: ACTIVE_ITEM } },
                    select: {
                        id: true,
                        planLineId: true,
                        status: true,
                        amountVnd: true,
                        paidAmountVnd: true,
                        batch: {
                            select: {
                                id: true,
                                batchNo: true,
                                status: true,
                                files: { where: { fileType: TermPaymentBatchFileType.UNC }, select: { id: true }, take: 1 },
                            },
                        },
                    },
                },
            },
            orderBy: [{ requestDate: 'asc' }],
            take: 800,
        })

        const rows: PaymentQueueRow[] = []
        for (const request of requests) {
            const order = request.purchaseOrder
            const source: QueueSource =
                order.bizType === PurchaseBizType.TERM ? 'TERM' : order.orderType === PurchaseOrderType.LOT ? 'TM_LOT' : 'TM_RETAIL'
            const isTerm = source === 'TERM'
            const lines = request.plan?.lines ?? []
            const base = {
                source,
                requestId: request.id,
                requestNo: request.requestNo,
                requestDate: request.requestDate,
                requestStatus: request.status,
                purchaseOrderId: order.id,
                orderNo: order.orderNo,
                partyCode: order.supplier?.code ?? null,
                partyName: order.supplier?.name || request.supplierName,
                paymentDeadline: request.paymentDeadline,
                content: request.content,
                category: null,
            }
            const flagsOf = (due: Date | null, open: boolean) => {
                const flags: string[] = []
                if (open && due && due.getTime() < startOfToday()) flags.push('OVERDUE')
                return flags
            }

            // Trả lại mua hàng: một dòng cho cả đề nghị, không chi.
            if (request.status === TermPaymentRequestStatus.BANK_RETURNED) {
                rows.push({
                    ...base,
                    key: `R:${request.id}`,
                    stages: ['RETURNED'],
                    lineId: null,
                    lineNo: null,
                    lineCount: lines.length || null,
                    dueDate: request.paymentDeadline,
                    amount: n(request.amountVnd),
                    paidAmount: 0,
                    remainingAmount: n(request.amountVnd),
                    unmatchedAmount: 0,
                    method: null,
                    sourceAccount: null,
                    beneficiary: { bankName: request.beneficiaryBankName, accountNo: request.beneficiaryAccountNo },
                    batch: null,
                    matchKeys: [],
                    note: `Đã trả mua hàng${request.returnedReason ? ': ' + request.returnedReason : ''}`,
                    flags: [],
                })
                continue
            }

            // Việc kế hoạch (bắt buộc với ngân hàng để GĐ biết dòng tiền) là một dòng riêng cho cả đề nghị, chạy
            // song song với việc chi: chưa có / nháp / bị từ chối → chờ lập; đã gửi → chờ GĐ duyệt. Đã chi đủ thì thôi.
            const planStatus = request.plan?.status
            const planStage: QueueStage | null =
                request.status === TermPaymentRequestStatus.PAID
                    ? null
                    : !planStatus || planStatus === PaymentPlanStatus.DRAFT || planStatus === PaymentPlanStatus.REJECTED
                      ? 'PLAN'
                      : planStatus === PaymentPlanStatus.PENDING_APPROVAL
                        ? 'APPROVAL'
                        : null
            if (planStage) {
                const plannedTotal = lines.reduce((sum, line) => sum + n(line.amountVnd), 0)
                rows.push({
                    ...base,
                    key: `P:${request.id}`,
                    stages: [planStage],
                    lineId: null,
                    lineNo: null,
                    lineCount: lines.length || null,
                    dueDate: lines[0]?.plannedDate ?? request.paymentDeadline,
                    amount: n(request.amountVnd),
                    paidAmount: 0,
                    remainingAmount: n(request.amountVnd),
                    unmatchedAmount: 0,
                    method: null,
                    sourceAccount: lines[0]?.bankAccount ?? null,
                    beneficiary: { bankName: request.beneficiaryBankName, accountNo: request.beneficiaryAccountNo },
                    batch: null,
                    matchKeys: [],
                    note:
                        planStatus === PaymentPlanStatus.REJECTED
                            ? `GĐ trả lại kế hoạch${request.plan?.decisionNote ? ': ' + request.plan.decisionNote : ''}`
                            : planStatus === PaymentPlanStatus.DRAFT
                              ? 'Kế hoạch nháp, chưa gửi GĐ'
                              : lines.length && Math.abs(plannedTotal - n(request.amountVnd)) >= 1
                                ? 'Kế hoạch lệch số tiền đề nghị'
                                : null,
                    flags: flagsOf(request.paymentDeadline, true),
                })
            }

            const unmatchedOf = (payments: typeof request.payments) =>
                payments
                    .filter((payment) => payment.fundingSource === PaymentFundingSource.OWN_BANK)
                    .map((payment) => ({ id: payment.id, open: n(payment.amountVnd) - payment.reconciliations.reduce((sum, row) => sum + n(row.amountVnd), 0) }))
                    .filter((payment) => payment.open > 0.5)

            // Việc chi: có kế hoạch thì mỗi đợt một dòng (duyệt hay chưa, đợt chỉ là dự kiến), chưa có thì
            // một dòng cho cả đề nghị. Lần chi chưa gắn đợt (chi trước khi lập kế hoạch) chia dần vào các đợt.
            // TERM đã lập bảng kê theo cả đề nghị thì đi theo dòng bảng kê đó.
            const requestLevelItem = request.batchItems.find((item) => !item.planLineId) ?? null
            const unlinkedPaid = request.payments.filter((payment) => !payment.planLineId || !lines.some((line) => line.id === payment.planLineId))
            let unlinkedLeft = unlinkedPaid.reduce((sum, payment) => sum + n(payment.amountVnd), 0)
            const segments = lines.length && !(isTerm && requestLevelItem)
                ? lines.map((line, index) => ({
                      lineId: line.id as string | null,
                      lineNo: index + 1 as number | null,
                      amount: n(line.amountVnd),
                      plannedDate: line.plannedDate as Date | null,
                      method: line.method as string | null,
                      sourceAccount: line.bankAccount as PaymentQueueRow['sourceAccount'],
                      beneficiary: { bankName: line.beneficiaryBankName, accountNo: line.beneficiaryAccountNo },
                      payments: request.payments.filter((payment) => payment.planLineId === line.id),
                      item: request.batchItems.find((item) => item.planLineId === line.id) ?? null,
                      allowUnlinked: true,
                  }))
                : [
                      {
                          lineId: null,
                          lineNo: null,
                          amount: n(request.amountVnd),
                          plannedDate: request.paymentDeadline,
                          method: null,
                          sourceAccount: null,
                          beneficiary: { bankName: request.beneficiaryBankName, accountNo: request.beneficiaryAccountNo },
                          payments: request.payments,
                          item: requestLevelItem ?? request.batchItems[0] ?? null,
                          allowUnlinked: false,
                      },
                  ]

            for (const segment of segments) {
                const item = segment.item
                const flags: string[] = []
                const stages: QueueStage[] = []
                const matchKeys: string[] = []
                let paid: number
                let remaining: number
                let unmatched = 0
                let note: string | null = null

                if (isTerm) {
                    // TERM chi qua bảng kê: đợt chưa vào bảng kê thì chờ lập; bảng kê nháp thì chờ gửi;
                    // đã gửi mà chưa khớp sao kê thì chờ khớp.
                    paid = item ? n(item.paidAmountVnd) : 0
                    remaining = request.status === TermPaymentRequestStatus.PAID ? 0 : positive(segment.amount - paid)
                    if (!item) {
                        if (remaining) {
                            stages.push('PAY')
                            // Ngân hàng chi trước khi lập bảng kê: khớp thẳng từ sao kê (tự lập bảng kê).
                            matchKeys.push('TR:' + request.id + ':' + (segment.lineId ?? '-'))
                        }
                    } else if (item.status !== TermPaymentBatchItemStatus.PAID) {
                        if (item.batch.status === TermPaymentBatchStatus.DRAFT) {
                            stages.push('PAY')
                            note = `Bảng kê ${item.batch.batchNo} chưa gửi ngân hàng`
                        } else {
                            stages.push('MATCH')
                            unmatched = positive(n(item.amountVnd) - paid)
                            matchKeys.push(`TI:${item.id}`)
                        }
                        if (!item.batch.files.length) flags.push('MISSING_UNC')
                    }
                    if (!stages.length) stages.push('DONE')
                } else {
                    paid = segment.payments.reduce((sum, payment) => sum + n(payment.amountVnd), 0)
                    if (segment.allowUnlinked && unlinkedLeft > 0) {
                        const share = Math.min(unlinkedLeft, positive(segment.amount - paid))
                        paid += share
                        unlinkedLeft -= share
                    }
                    remaining = request.status === TermPaymentRequestStatus.PAID ? 0 : positive(segment.amount - paid)
                    const open = unmatchedOf(segment.payments)
                    unmatched = open.reduce((sum, payment) => sum + payment.open, 0)
                    if (remaining && request.status !== TermPaymentRequestStatus.PAID) {
                        stages.push('PAY')
                        matchKeys.push(`CL:${request.id}:${segment.lineId ?? '-'}`)
                    }
                    if (open.length) {
                        stages.push('MATCH')
                        matchKeys.push(...open.map((payment) => `CP:${payment.id}`))
                    }
                    if (!stages.length) stages.push('DONE')
                }
                flags.unshift(...flagsOf(segment.plannedDate, !stages.includes('DONE')))

                rows.push({
                    ...base,
                    key: segment.lineId ? `L:${segment.lineId}` : `R:${request.id}`,
                    stages,
                    lineId: segment.lineId,
                    lineNo: segment.lineNo,
                    lineCount: lines.length || null,
                    dueDate: segment.plannedDate,
                    amount: segment.amount,
                    paidAmount: paid,
                    remainingAmount: remaining,
                    unmatchedAmount: unmatched,
                    method: segment.method,
                    sourceAccount: segment.sourceAccount,
                    beneficiary: segment.beneficiary,
                    batch: item
                        ? {
                              id: item.batch.id,
                              batchNo: item.batch.batchNo,
                              status: item.batch.status,
                              hasUnc: item.batch.files.length > 0,
                              itemId: item.id,
                              itemStatus: item.status,
                          }
                        : null,
                    matchKeys,
                    note,
                    flags,
                })
            }
        }
        return rows
    }

    private async generalRows(doneSince: Date): Promise<PaymentQueueRow[]> {
        const requests = await this.prisma.generalPaymentRequest.findMany({
            where: {
                status: { not: GeneralPaymentRequestStatus.CANCELLED },
                OR: [{ status: { not: GeneralPaymentRequestStatus.PAID } }, { updatedAt: { gte: doneSince } }],
            },
            include: {
                payments: {
                    select: {
                        id: true,
                        amountVnd: true,
                        fundingSource: true,
                        sourceBankAccount: { select: { id: true, bankCode: true, accountNo: true } },
                        reconciliations: { where: { reversedAt: null }, select: { id: true } },
                    },
                },
            },
            orderBy: [{ requestDate: 'asc' }],
            take: 500,
        })
        return requests.map((request) => {
            const paid = request.payments.reduce((sum, payment) => sum + n(payment.amountVnd), 0)
            const remaining = positive(n(request.amountVnd) - paid)
            const open = request.payments.filter((payment) => payment.fundingSource === PaymentFundingSource.OWN_BANK && !payment.reconciliations.length)
            const stages: QueueStage[] = []
            const matchKeys: string[] = []
            let note: string | null = null
            switch (request.status) {
                case GeneralPaymentRequestStatus.PENDING_APPROVAL:
                    stages.push('APPROVAL')
                    break
                case GeneralPaymentRequestStatus.REJECTED:
                case GeneralPaymentRequestStatus.BANK_RETURNED:
                    stages.push('RETURNED')
                    note = request.status === GeneralPaymentRequestStatus.REJECTED
                        ? `GĐ từ chối${request.approvalNote ? ': ' + request.approvalNote : ''}`
                        : `Đã trả lại${request.returnedReason ? ': ' + request.returnedReason : ''}`
                    break
                default:
                    if (remaining && request.status !== GeneralPaymentRequestStatus.PAID) {
                        stages.push('PAY')
                        matchKeys.push(`GR:${request.id}`)
                    }
                    if (open.length) {
                        stages.push('MATCH')
                        matchKeys.push(...open.map((payment) => `GP:${payment.id}`))
                    }
                    if (!stages.length) stages.push('DONE')
            }
            const flags: string[] = []
            if (!stages.includes('DONE') && !stages.includes('RETURNED') && request.paymentDeadline && request.paymentDeadline.getTime() < startOfToday()) flags.push('OVERDUE')
            if (stages.includes('PAY') && !request.beneficiaryAccountNo) flags.push('NO_BENEFICIARY_ACCOUNT')
            return {
                key: `G:${request.id}`,
                source: 'GENERAL' as const,
                stages,
                requestId: request.id,
                requestNo: request.requestNo,
                requestDate: request.requestDate,
                requestStatus: request.status,
                purchaseOrderId: null,
                orderNo: null,
                partyCode: null,
                partyName: request.beneficiaryName,
                lineId: null,
                lineNo: null,
                lineCount: null,
                dueDate: request.paymentDeadline,
                paymentDeadline: request.paymentDeadline,
                amount: n(request.amountVnd),
                paidAmount: paid,
                remainingAmount: remaining,
                unmatchedAmount: open.reduce((sum, payment) => sum + n(payment.amountVnd), 0),
                method: null,
                sourceAccount: open[0]?.sourceBankAccount ?? request.payments[0]?.sourceBankAccount ?? null,
                beneficiary: { bankName: request.beneficiaryBankName, accountNo: request.beneficiaryAccountNo },
                batch: null,
                matchKeys,
                content: request.content,
                category: request.category,
                sourceType: request.sourceType,
                sourceId: request.sourceId,
                note,
                flags,
            }
        })
    }
}

function startOfToday() {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
}
