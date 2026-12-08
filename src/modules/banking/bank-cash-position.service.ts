import { PAYABLE_REQUEST_STATUSES } from 'src/modules/purchases/commercial-payments/payment-request-status'
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
    BankTxnDirection,
    BankTxnReconciliationStatus,
    OpeningBalanceBatchStatus,
    PaymentPlanLineStatus,
    PaymentPlanMethod,
    PaymentPlanStatus,
    Prisma,
    TermPaymentBatchItemStatus,
    TermPaymentRequestStatus,
} from '@prisma/client'
import { PrismaService } from '../../infra/prisma/prisma.service'

/** Ngày theo giờ Việt Nam, dạng YYYY-MM-DD. So sánh chuỗi là so sánh ngày. */
type Day = string

type DailyFlow = { day: Day; incoming: number; outgoing: number; count: number }
type Opening = { amount: number; cutoverDate: Day; batchNo: string }

const VN_OFFSET = '+07:00'

function toDay(date: Date): Day {
    // Tiến trình chạy theo giờ Việt Nam (xem common/timezone), nên getter địa phương cho đúng ngày VN.
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function addDays(day: Day, days: number): Day {
    const date = new Date(`${day}T00:00:00${VN_OFFSET}`)
    date.setDate(date.getDate() + days)
    return toDay(date)
}

function startOf(day: Day) {
    return new Date(`${day}T00:00:00${VN_OFFSET}`)
}

function parseDay(value: string | undefined, fallback: Day): Day {
    if (!value) return fallback
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(startOf(value).getTime())) {
        throw new BadRequestException({ code: 'INVALID_DATE', message: 'Ngày không hợp lệ.' })
    }
    return value
}

/**
 * Tiền tại ngân hàng: số dư của từng tài khoản công ty.
 *
 * Số dư = số dư đầu kỳ (đợt số dư đầu kỳ đã ghi sổ, tại đầu ngày chốt) + tiền vào − tiền ra từ ngày
 * chốt. Mọi dòng sao kê đều tính, kể cả dòng đã "bỏ qua" khi đối soát (phí, chuyển nội bộ): bỏ qua chỉ
 * nghĩa là không liên quan công nợ, tiền thì vẫn chạy. Tài khoản chưa có số dư đầu được đánh dấu để
 * người xem biết con số chỉ là chênh lệch vào − ra.
 */
@Injectable()
export class BankCashPositionService {
    constructor(private readonly prisma: PrismaService) {}

    /** Số dư đầu đang hiệu lực của mỗi tài khoản: đợt đã ghi sổ có ngày chốt gần nhất. */
    private async openings(accountIds: string[]) {
        const lines = await this.prisma.openingBalanceBankLine.findMany({
            where: { bankAccountId: { in: accountIds }, batch: { status: OpeningBalanceBatchStatus.POSTED } },
            select: { bankAccountId: true, amount: true, batch: { select: { batchNo: true, cutoverDate: true } } },
            orderBy: { batch: { cutoverDate: 'desc' } },
        })
        const byAccount = new Map<string, Opening>()
        for (const line of lines) {
            if (byAccount.has(line.bankAccountId)) continue
            byAccount.set(line.bankAccountId, {
                amount: Number(line.amount),
                cutoverDate: line.batch.cutoverDate.toISOString().slice(0, 10),
                batchNo: line.batch.batchNo,
            })
        }
        return byAccount
    }

    /** Tiền vào / ra theo ngày (giờ VN) của từng tài khoản. */
    private async dailyFlows(accountIds: string[]) {
        const byAccount = new Map<string, DailyFlow[]>()
        if (!accountIds.length) return byAccount
        // txnDate lưu UTC không kèm múi giờ; cộng 7 giờ để gom theo ngày Việt Nam.
        const rows = await this.prisma.$queryRaw<
            Array<{ bankAccountId: string; day: Date; incoming: Prisma.Decimal | null; outgoing: Prisma.Decimal | null; count: bigint }>
        >`
            SELECT "bankAccountId",
                   ("txnDate" + interval '7 hours')::date AS day,
                   SUM(CASE WHEN "direction" = 'IN' THEN "amount" ELSE 0 END) AS incoming,
                   SUM(CASE WHEN "direction" = 'OUT' THEN "amount" ELSE 0 END) AS outgoing,
                   COUNT(*) AS count
            FROM "BankTransaction"
            WHERE "bankAccountId" IN (${Prisma.join(accountIds.map((id) => Prisma.sql`${id}::uuid`))})
            GROUP BY 1, 2
            ORDER BY 1, 2
        `
        for (const row of rows) {
            const list = byAccount.get(row.bankAccountId) ?? []
            list.push({
                day: row.day.toISOString().slice(0, 10),
                incoming: Number(row.incoming ?? 0),
                outgoing: Number(row.outgoing ?? 0),
                count: Number(row.count),
            })
            byAccount.set(row.bankAccountId, list)
        }
        return byAccount
    }

    /** Các ngày được tính vào số dư: từ ngày chốt trở đi (hoặc toàn bộ khi chưa có số dư đầu). */
    private counted(flows: DailyFlow[], opening?: Opening) {
        return opening ? flows.filter((flow) => flow.day >= opening.cutoverDate) : flows
    }

    /** Số dư tại đầu ngày `day` (chưa gồm giao dịch của ngày đó). */
    private balanceBefore(flows: DailyFlow[], opening: Opening | undefined, day: Day) {
        return this.counted(flows, opening)
            .filter((flow) => flow.day < day)
            .reduce((sum, flow) => sum + flow.incoming - flow.outgoing, opening?.amount ?? 0)
    }

    /**
     * Tiền sắp chi theo các đợt kế hoạch thanh toán của ngân hàng (duyệt hay chưa — kế hoạch là để GĐ thấy
     * dòng tiền; bỏ kế hoạch bị GĐ trả lại), đến hạn trong `days` ngày tới (gồm cả đợt quá hạn chưa chi), của
     * đề nghị còn chờ chi. Đợt giải ngân tách riêng: tiền vay về rồi chuyển đi, không rút tiền sẵn có.
     */
    private async upcomingPayments(accountIds: string[], until: Day) {
        const lines = await this.prisma.paymentRequestPlanLine.findMany({
            where: {
                bankAccountId: { in: accountIds },
                status: { not: PaymentPlanLineStatus.PAID },
                plannedDate: { lte: new Date(`${until}T00:00:00.000Z`) },
                plan: {
                    status: { not: PaymentPlanStatus.REJECTED },
                    paymentRequest: { status: { in: PAYABLE_REQUEST_STATUSES } },
                },
            },
            select: {
                bankAccountId: true,
                amountVnd: true,
                method: true,
                plannedDate: true,
                payments: { select: { amountVnd: true } },
                batchItems: {
                    where: { status: { notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED] } },
                    select: { paidAmountVnd: true },
                },
            },
        })
        const today = toDay(new Date())
        const byAccount = new Map<string, { transfer: number; disbursement: number; lineCount: number; overdueCount: number }>()
        for (const line of lines) {
            const paid =
                line.payments.reduce((sum, payment) => sum + Number(payment.amountVnd), 0) +
                line.batchItems.reduce((sum, item) => sum + Number(item.paidAmountVnd), 0)
            const remaining = Number(line.amountVnd) - paid
            if (remaining <= 0) continue
            const entry = byAccount.get(line.bankAccountId) ?? { transfer: 0, disbursement: 0, lineCount: 0, overdueCount: 0 }
            if (line.method === PaymentPlanMethod.DISBURSEMENT) entry.disbursement += remaining
            else entry.transfer += remaining
            entry.lineCount += 1
            if (line.plannedDate.toISOString().slice(0, 10) < today) entry.overdueCount += 1
            byAccount.set(line.bankAccountId, entry)
        }
        return byAccount
    }

    async overview(query: { fromDate?: string; toDate?: string; upcomingDays?: string }) {
        const today = toDay(new Date())
        const fromDate = parseDay(query.fromDate, `${today.slice(0, 8)}01`)
        const toDate = parseDay(query.toDate, today)
        if (fromDate > toDate) throw new BadRequestException({ code: 'INVALID_DATE_RANGE', message: 'Từ ngày phải trước đến ngày.' })
        const upcomingDays = Math.min(Math.max(Number(query.upcomingDays) || 7, 1), 90)

        const accounts = await this.prisma.bankAccount.findMany({
            where: { isActive: true },
            select: { id: true, bankCode: true, bankName: true, accountNo: true, accountName: true, currency: true },
            orderBy: [{ bankCode: 'asc' }, { accountNo: 'asc' }],
        })
        const accountIds = accounts.map((account) => account.id)
        const [openings, flowsByAccount, upcoming, pending] = await Promise.all([
            this.openings(accountIds),
            this.dailyFlows(accountIds),
            this.upcomingPayments(accountIds, addDays(today, upcomingDays)),
            this.prisma.bankTransaction.groupBy({
                by: ['bankAccountId'],
                where: {
                    bankAccountId: { in: accountIds },
                    reconciliationStatus: { notIn: [BankTxnReconciliationStatus.ALLOCATED, BankTxnReconciliationStatus.IGNORED] },
                },
                _count: { _all: true },
            }),
        ])
        const pendingByAccount = new Map(pending.map((row) => [row.bankAccountId, row._count._all]))
        const tomorrow = addDays(today, 1)
        const monthStart = `${today.slice(0, 8)}01`

        const rows = accounts.map((account) => {
            const opening = openings.get(account.id)
            const flows = flowsByAccount.get(account.id) ?? []
            const counted = this.counted(flows, opening)
            const inPeriod = counted.filter((flow) => flow.day >= fromDate && flow.day <= toDate)
            const current = this.balanceBefore(flows, opening, tomorrow)
            const due = upcoming.get(account.id)
            return {
                bankAccountId: account.id,
                bankCode: account.bankCode,
                bankName: account.bankName,
                accountNo: account.accountNo,
                accountName: account.accountName,
                // Chưa có số dư đầu thì các con số chỉ là tiền vào trừ tiền ra đã ghi nhận.
                hasOpening: Boolean(opening),
                opening: opening ?? null,
                periodOpening: this.balanceBefore(flows, opening, fromDate),
                periodIncoming: inPeriod.reduce((sum, flow) => sum + flow.incoming, 0),
                periodOutgoing: inPeriod.reduce((sum, flow) => sum + flow.outgoing, 0),
                periodClosing: this.balanceBefore(flows, opening, addDays(toDate, 1)),
                periodCount: inPeriod.reduce((sum, flow) => sum + flow.count, 0),
                current,
                changeToday: current - this.balanceBefore(flows, opening, today),
                changeThisMonth: current - this.balanceBefore(flows, opening, monthStart),
                // Sao kê mới nhất đã nhập: số dư chỉ đáng tin đến ngày này.
                lastTransactionDate: flows.length ? flows[flows.length - 1].day : null,
                pendingReconciliation: pendingByAccount.get(account.id) ?? 0,
                upcomingTransfer: due?.transfer ?? 0,
                upcomingDisbursement: due?.disbursement ?? 0,
                upcomingLineCount: due?.lineCount ?? 0,
                upcomingOverdueCount: due?.overdueCount ?? 0,
                // Giải ngân có tiền vay bù vào nên không trừ vào tiền sẵn có.
                projected: current - (due?.transfer ?? 0),
            }
        })

        const bankMap = new Map<string, { bankCode: string; bankName: string | null; current: number; accountCount: number; lastTransactionDate: Day | null; upcomingTransfer: number; missingOpening: number }>()
        for (const row of rows) {
            const bank = bankMap.get(row.bankCode) ?? {
                bankCode: row.bankCode,
                bankName: row.bankName ?? null,
                current: 0,
                accountCount: 0,
                lastTransactionDate: null,
                upcomingTransfer: 0,
                missingOpening: 0,
            }
            bank.current += row.current
            bank.accountCount += 1
            bank.upcomingTransfer += row.upcomingTransfer
            if (!row.hasOpening) bank.missingOpening += 1
            // Lấy ngày cũ nhất trong các tài khoản: ngân hàng chỉ "mới" khi mọi tài khoản đều mới.
            if (row.lastTransactionDate && (!bank.lastTransactionDate || row.lastTransactionDate < bank.lastTransactionDate)) {
                bank.lastTransactionDate = row.lastTransactionDate
            }
            bankMap.set(row.bankCode, bank)
        }
        const sum = (pick: (row: (typeof rows)[number]) => number) => rows.reduce((total, row) => total + pick(row), 0)

        return {
            asOf: today,
            fromDate,
            toDate,
            upcomingDays,
            totals: {
                current: sum((row) => row.current),
                changeToday: sum((row) => row.changeToday),
                changeThisMonth: sum((row) => row.changeThisMonth),
                periodIncoming: sum((row) => row.periodIncoming),
                periodOutgoing: sum((row) => row.periodOutgoing),
                upcomingTransfer: sum((row) => row.upcomingTransfer),
                upcomingDisbursement: sum((row) => row.upcomingDisbursement),
                projected: sum((row) => row.projected),
                missingOpeningCount: rows.filter((row) => !row.hasOpening).length,
            },
            banks: [...bankMap.values()].sort((a, b) => b.current - a.current),
            accounts: rows,
        }
    }

    /** Sổ chi tiết một tài khoản: số dư đầu kỳ xem, từng giao dịch và số dư sau giao dịch đó. */
    async ledger(bankAccountId: string, query: { fromDate?: string; toDate?: string }) {
        const today = toDay(new Date())
        const fromDate = parseDay(query.fromDate, `${today.slice(0, 8)}01`)
        const toDate = parseDay(query.toDate, today)
        if (fromDate > toDate) throw new BadRequestException({ code: 'INVALID_DATE_RANGE', message: 'Từ ngày phải trước đến ngày.' })

        const account = await this.prisma.bankAccount.findUnique({
            where: { id: bankAccountId },
            select: { id: true, bankCode: true, bankName: true, accountNo: true, accountName: true },
        })
        if (!account) throw new NotFoundException('BANK_ACCOUNT_NOT_FOUND')
        const [openings, flowsByAccount] = await Promise.all([this.openings([bankAccountId]), this.dailyFlows([bankAccountId])])
        const opening = openings.get(bankAccountId)
        const flows = flowsByAccount.get(bankAccountId) ?? []
        // Trước ngày chốt số dư đầu thì giao dịch không tính vào số dư, nên sổ bắt đầu từ ngày chốt.
        const effectiveFrom = opening && opening.cutoverDate > fromDate ? opening.cutoverDate : fromDate
        const openingBalance = this.balanceBefore(flows, opening, effectiveFrom)

        const LIMIT = 2000
        const transactions = await this.prisma.bankTransaction.findMany({
            where: { bankAccountId, txnDate: { gte: startOf(effectiveFrom), lt: startOf(addDays(toDate, 1)) } },
            select: {
                id: true,
                txnDate: true,
                direction: true,
                amount: true,
                description: true,
                counterpartyName: true,
                externalRef: true,
                reconciliationStatus: true,
            },
            orderBy: [{ txnDate: 'asc' }, { createdAt: 'asc' }],
            take: LIMIT + 1,
        })
        const truncated = transactions.length > LIMIT
        let running = openingBalance
        const rows = transactions.slice(0, LIMIT).map((txn) => {
            const amount = Number(txn.amount)
            running += txn.direction === BankTxnDirection.IN ? amount : -amount
            return { ...txn, amount, balanceAfter: running }
        })
        return {
            account,
            fromDate: effectiveFrom,
            toDate,
            hasOpening: Boolean(opening),
            opening: opening ?? null,
            openingBalance,
            closingBalance: running,
            truncated,
            transactions: rows,
        }
    }
}
