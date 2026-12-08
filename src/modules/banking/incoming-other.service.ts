import { Injectable } from '@nestjs/common'
import {
    BankTxnDirection,
    BankTxnMatchStatus,
    PaymentPlanMethod,
    PaymentPlanStatus,
    Prisma,
    TermSettlementAdjustmentStatus,
    TermSettlementAdjustmentType,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'

/**
 * "Tiền vào khác": dòng tiền vào không phải khách trả nợ.
 * - RF: nhà cung cấp hoàn tiền chênh lệch theo quyết toán TERM (ghi nhận ở phiếu quyết toán).
 * - DB: tiền giải ngân khoản vay về tài khoản công ty (gắn vào đợt kế hoạch chi theo giải ngân).
 * Thu khác (hoàn ứng, thanh lý...) không có chứng từ để khớp: ghi lý do bằng thao tác bỏ qua có phân loại.
 * Service này chỉ gợi ý; khớp dùng lại API sẵn có của phiếu quyết toán / đợt giải ngân.
 */
export type IncomingOtherTarget = {
    key: string
    kind: 'REFUND' | 'DISBURSEMENT'
    id: string
    label: string
    detail: string
    amount: number
    date: string | null
    bankAccountId: string | null
    purchaseOrderId: string
    orderNo: string
    partyName: string | null
}

export type IncomingOtherSuggestion = { key: string; confidence: 'HIGH' | 'MEDIUM'; reason: string }

export type IncomingOtherLink = { kind: 'REFUND' | 'DISBURSEMENT'; label: string; purchaseOrderId: string; targetId: string }

const n = (value: Prisma.Decimal.Value | null | undefined) => (value === null || value === undefined ? 0 : Number(value))
/** Bỏ dấu, viết hoa, chỉ giữ chữ số: ngân hàng hay cắt dấu gạch, dấu cách của mã đơn. */
const compact = (value: string | null | undefined) =>
    (value ?? '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/đ/gi, 'D')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
const DISBURSEMENT_WORDS = /GIAI\s*NGAN|\bGN\b|KHOAN\s*VAY|\bVAY\b|DISBURSE/i
const DAY = 86_400_000

@Injectable()
export class IncomingOtherService {
    constructor(private readonly prisma: PrismaService) {}

    /** Các khoản đang chờ tiền về: NCC phải hoàn (đã chốt, chưa nhận) và đợt giải ngân chưa gắn dòng sao kê. */
    async targets(): Promise<IncomingOtherTarget[]> {
        const [refunds, lines] = await Promise.all([
            this.prisma.purchaseTermSettlementAdjustment.findMany({
                where: { status: TermSettlementAdjustmentStatus.CONFIRMED, adjustmentType: TermSettlementAdjustmentType.REFUND, receivedAt: null },
                select: {
                    id: true,
                    amountVnd: true,
                    confirmedAt: true,
                    documentNo: true,
                    purchaseOrderId: true,
                    purchaseOrder: { select: { orderNo: true, supplier: { select: { code: true, name: true } } } },
                },
                orderBy: { confirmedAt: 'asc' },
                take: 300,
            }),
            this.prisma.paymentRequestPlanLine.findMany({
                where: { method: PaymentPlanMethod.DISBURSEMENT, disbursementTransactionId: null, plan: { status: PaymentPlanStatus.APPROVED } },
                select: {
                    id: true,
                    amountVnd: true,
                    plannedDate: true,
                    bankAccountId: true,
                    lenderBankName: true,
                    creditFacilityRef: true,
                    sortOrder: true,
                    plan: {
                        select: {
                            paymentRequest: {
                                select: {
                                    requestNo: true,
                                    purchaseOrderId: true,
                                    purchaseOrder: { select: { orderNo: true, supplier: { select: { code: true, name: true } } } },
                                },
                            },
                        },
                    },
                },
                orderBy: { plannedDate: 'asc' },
                take: 300,
            }),
        ])
        return [
            ...refunds.map((row) => ({
                key: `RF:${row.id}`,
                kind: 'REFUND' as const,
                id: row.id,
                label: `NCC hoàn · ${row.purchaseOrder.orderNo}`,
                detail: [row.purchaseOrder.supplier?.code ?? row.purchaseOrder.supplier?.name, row.documentNo ? `QT ${row.documentNo}` : 'quyết toán TERM']
                    .filter(Boolean)
                    .join(' · '),
                amount: n(row.amountVnd),
                date: row.confirmedAt?.toISOString() ?? null,
                bankAccountId: null,
                purchaseOrderId: row.purchaseOrderId,
                orderNo: row.purchaseOrder.orderNo,
                partyName: row.purchaseOrder.supplier?.name ?? null,
            })),
            ...lines.map((line) => {
                const request = line.plan.paymentRequest
                return {
                    key: `DB:${line.id}`,
                    kind: 'DISBURSEMENT' as const,
                    id: line.id,
                    label: `Giải ngân · ${request.requestNo}`,
                    detail: [line.lenderBankName, line.creditFacilityRef, request.purchaseOrder.supplier?.code].filter(Boolean).join(' · ') || 'đợt giải ngân',
                    amount: n(line.amountVnd),
                    date: line.plannedDate?.toISOString() ?? null,
                    bankAccountId: line.bankAccountId,
                    purchaseOrderId: request.purchaseOrderId,
                    orderNo: request.purchaseOrder.orderNo,
                    partyName: line.lenderBankName ?? null,
                }
            }),
        ]
    }

    /**
     * Gợi ý cho các dòng tiền vào chưa xử lý và nhãn "đã khớp" cho dòng đã gắn phiếu hoàn / đợt giải ngân.
     * Chắc chắn: đúng số tiền + (mã đơn/NCC trong nội dung với tiền hoàn; đúng TK nhận + chữ giải ngân/tên NH cho vay với giải ngân).
     */
    async lookup(transactionIds: string[]) {
        const ids = [...new Set(transactionIds)].slice(0, 500)
        const [txns, targets, refundLinks, disbursementLinks] = await Promise.all([
            this.prisma.bankTransaction.findMany({
                where: { id: { in: ids }, direction: BankTxnDirection.IN },
                select: {
                    id: true,
                    amount: true,
                    txnDate: true,
                    description: true,
                    counterpartyName: true,
                    bankAccountId: true,
                    matchStatus: true,
                    isConfirmed: true,
                    reconciliationStatus: true,
                },
            }),
            this.targets(),
            this.prisma.purchaseTermSettlementAdjustment.findMany({
                where: { bankTransactionId: { in: ids } },
                select: { id: true, bankTransactionId: true, purchaseOrderId: true, purchaseOrder: { select: { orderNo: true } } },
            }),
            this.prisma.paymentRequestPlanLine.findMany({
                where: { disbursementTransactionId: { in: ids } },
                select: { id: true, disbursementTransactionId: true, plan: { select: { paymentRequest: { select: { requestNo: true, purchaseOrderId: true } } } } },
            }),
        ])

        const suggestions: Record<string, IncomingOtherSuggestion[]> = {}
        for (const txn of txns) {
            const open = txn.matchStatus === BankTxnMatchStatus.UNMATCHED && !txn.isConfirmed && txn.reconciliationStatus !== 'IGNORED'
            if (!open) continue
            const list = this.suggest(txn, targets)
            if (list.length) suggestions[txn.id] = list
        }
        const links: Record<string, IncomingOtherLink> = {}
        for (const row of refundLinks) {
            if (row.bankTransactionId) links[row.bankTransactionId] = { kind: 'REFUND', label: `NCC hoàn · ${row.purchaseOrder.orderNo}`, purchaseOrderId: row.purchaseOrderId, targetId: row.id }
        }
        for (const row of disbursementLinks) {
            const request = row.plan.paymentRequest
            if (row.disbursementTransactionId) {
                links[row.disbursementTransactionId] = { kind: 'DISBURSEMENT', label: `Giải ngân · ${request.requestNo}`, purchaseOrderId: request.purchaseOrderId, targetId: row.id }
            }
        }
        return { targets, suggestions, links }
    }

    suggest(
        txn: { amount: Prisma.Decimal.Value; txnDate: Date; description: string | null; counterpartyName: string | null; bankAccountId: string },
        targets: IncomingOtherTarget[],
    ): IncomingOtherSuggestion[] {
        const amount = n(txn.amount)
        const text = compact(`${txn.description ?? ''} ${txn.counterpartyName ?? ''}`)
        const raw = `${txn.description ?? ''} ${txn.counterpartyName ?? ''}`
        const out: (IncomingOtherSuggestion & { score: number })[] = []
        for (const target of targets) {
            const exact = Math.abs(target.amount - amount) < 1
            if (target.kind === 'REFUND') {
                const orderHit = !!target.orderNo && text.includes(compact(target.orderNo))
                const partyHit = !!target.partyName && compact(target.partyName).length >= 6 && text.includes(compact(target.partyName))
                if (exact && (orderHit || partyHit)) out.push({ key: target.key, confidence: 'HIGH', reason: orderHit ? `Đúng số tiền, mã đơn ${target.orderNo}` : 'Đúng số tiền, tên NCC', score: 3 })
                else if (exact) out.push({ key: target.key, confidence: 'MEDIUM', reason: 'Đúng số tiền NCC phải hoàn', score: 2 })
                else if (orderHit) out.push({ key: target.key, confidence: 'MEDIUM', reason: `Nhắc mã đơn ${target.orderNo}, lệch số tiền`, score: 1 })
                continue
            }
            if (target.bankAccountId !== txn.bankAccountId || !exact) continue
            const days = target.date ? Math.abs(txn.txnDate.getTime() - new Date(target.date).getTime()) / DAY : 0
            const lenderHit = !!target.partyName && text.includes(compact(target.partyName))
            const word = DISBURSEMENT_WORDS.test(raw.normalize('NFD').replace(/[̀-ͯ]/g, ''))
            if ((word || lenderHit) && days <= 15) out.push({ key: target.key, confidence: 'HIGH', reason: word ? 'Đúng số tiền, nội dung giải ngân' : 'Đúng số tiền, tên NH cho vay', score: 3 })
            else if (days <= 7) out.push({ key: target.key, confidence: 'MEDIUM', reason: 'Đúng số tiền và TK nhận giải ngân', score: 2 })
        }
        out.sort((a, b) => b.score - a.score)
        // Hai khoản cùng chắc chắn thì không tự chọn: hạ xuống cần xem.
        if (out[0]?.confidence === 'HIGH' && out[1]?.confidence === 'HIGH') out[0] = { ...out[0], confidence: 'MEDIUM', reason: `${out[0].reason} (có khoản khác giống)` }
        return out.slice(0, 5).map(({ score: _score, ...rest }) => rest)
    }
}
