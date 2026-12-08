import { Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { vnDateKey } from 'src/common/utils/date.utils'
import { SupplierPayablesQueryDto } from './supplier-payables.dto'
import { payablesMoney, payablesPeriod, summarizePayables, PayablesBankRef, PayablesEvent, PayablesIssue } from './supplier-payables.logic'

const dec = (value: Prisma.Decimal.Value | null | undefined) => payablesMoney(value ?? 0)
const dateOnly = (date: Date) => date.toISOString().slice(0, 10)
const bankRef = (bank: any): PayablesBankRef => ({ id: bank.id, reference: bank.externalRef || bank.description || 'Giao dịch ngân hàng', date: vnDateKey(bank.txnDate), bankCode: bank.bankAccount.bankCode, accountNo: bank.bankAccount.accountNo, amount: String(bank.amount), currency: bank.bankAccount.currency ?? 'VND', description: bank.description ?? '', direction: bank.direction, counterpartyName: bank.counterpartyName ?? null })
const bankInclude = { include: { bankAccount: true } } as const
const orderHref = (order: any) => order.bizType === 'TERM' ? `/purchase-terms/${order.id}` : order.orderType === 'LOT' ? `/commercial-purchases/lots/${order.id}` : `/purchase-orders/${order.id}`
const entityRef = (entity: any) => ({ id: entity.id, code: entity.code, name: entity.party?.name ?? entity.code })
const partySelect = { id: true, code: true, name: true } as const
const entityInclude = { include: { party: { select: { name: true } } } } as const

@Injectable()
export class SupplierPayablesService {
    constructor(private readonly prisma: PrismaService) {}

    async build(query: SupplierPayablesQueryDto, allRows = false) {
        const { toExclusiveAt } = payablesPeriod(query)
        const currency = query.currency ?? 'VND'
        const supplierWhere: Prisma.PartyWhereInput = query.keyword?.trim() ? { OR: [{ code: { contains: query.keyword.trim(), mode: 'insensitive' } }, { name: { contains: query.keyword.trim(), mode: 'insensitive' } }] } : {}
        const orderWhere: Prisma.PurchaseOrderWhereInput = {
            currency, legalEntityId: query.legalEntityId, supplierCustomerId: query.supplierPartyId, supplier: supplierWhere,
        }
        const data = await this.prisma.$transaction(async (tx) => {
            const [entries, payments, termOrders, pendingOrders, entities] = await Promise.all([
                tx.payableLedgerEntry.findMany({
                    where: { effectiveAt: { lt: toExclusiveAt }, openItem: { currency, legalEntityId: query.legalEntityId, supplierPartyId: query.supplierPartyId, supplier: supplierWhere } },
                    include: { openItem: { include: { supplier: { select: partySelect }, legalEntity: entityInclude, invoice: { include: { purchaseOrder: true } } } }, allocation: { include: { bankTransaction: bankInclude } }, reversalOf: { include: { allocation: { include: { bankTransaction: bankInclude } } } } },
                    orderBy: [{ effectiveAt: 'asc' }, { id: 'asc' }],
                }),
                tx.paymentRequestPayment.findMany({
                    where: { paidAt: { lt: toExclusiveAt }, paymentRequest: { purchaseOrder: orderWhere } },
                    include: { paymentRequest: { include: { purchaseOrder: { include: { supplier: { select: partySelect }, legalEntity: entityInclude } } } }, reconciliations: { where: { reversedAt: null }, include: { bankTransaction: bankInclude } } },
                }),
                currency === 'VND' ? tx.purchaseOrder.findMany({
                    where: { ...orderWhere, bizType: 'TERM', createdAt: { lt: toExclusiveAt } },
                    include: {
                        supplier: { select: partySelect }, legalEntity: entityInclude,
                        pricingRuns: { where: { status: 'POSTED', postedAt: { lt: toExclusiveAt } }, include: { stages: { where: { stageType: 'FINAL' } } }, orderBy: { postedAt: 'asc' } },
                        termOrderDocuments: { where: { status: 'ACTIVE', createdAt: { lt: toExclusiveAt } }, orderBy: { createdAt: 'asc' } },
                        termSettlementAdjustments: { where: { status: 'CONFIRMED' }, include: { bankTransaction: bankInclude } },
                        termBankInstructions: { where: { status: 'MATCHED', bankTransactionId: { not: null } }, include: { bankTransaction: bankInclude } },
                    },
                }) : [],
                tx.purchaseOrder.findMany({
                    where: { ...orderWhere, bizType: 'COMMERCIAL', status: { notIn: ['DRAFT', 'CANCELLED'] }, orderDate: { lt: toExclusiveAt }, supplierInvoices: { none: { status: 'POSTED' } } },
                    select: { id: true, orderNo: true, bizType: true, orderType: true, currency: true, supplier: { select: partySelect }, legalEntity: entityInclude },
                }),
                tx.legalEntity.findMany({ include: { party: { select: { name: true } } }, orderBy: { code: 'asc' } }),
            ])
            return { entries, payments, termOrders, pendingOrders, entities }
        }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60000 })
        const events: PayablesEvent[] = []
        const issues: PayablesIssue[] = []
        const paymentById = new Map(data.payments.map((payment) => [payment.id, payment]))
        const invoiceOrders = new Set<string>()
        const bankCoverage = new Map<string, Prisma.Decimal>()
        for (const entry of data.entries) {
            const item = entry.openItem
            const invoice = item.invoice
            const order = invoice?.purchaseOrder
            if (order && entry.type === 'OPEN') invoiceOrders.add(order.id)
            // Applying an order advance to an invoice reallocates money; it is not another payment.
            if (entry.idempotencyKey.startsWith('commercial-prepay:')) continue
            const paymentId = entry.idempotencyKey.match(/^commercial-payment:([^:]+)/)?.[1]
            const payment = paymentId ? paymentById.get(paymentId) : undefined
            const bank = entry.allocation?.bankTransaction ?? entry.reversalOf?.allocation?.bankTransaction
            const banks = bank ? [bankRef(bank)] : (payment?.reconciliations ?? []).map((link) => bankRef(link.bankTransaction))
            const amount = item.settlementType === 'ADVANCE' ? dec(entry.amountDelta).negated() : dec(entry.amountDelta)
            if (order && bank) {
                const key = `${order.id}:${bank.id}`
                bankCoverage.set(key, (bankCoverage.get(key) ?? dec(0)).minus(amount))
            }
            events.push({ id: `ledger:${entry.id}`, date: vnDateKey(entry.effectiveAt), supplier: item.supplier, legalEntity: entityRef(item.legalEntity), currency: item.currency,
                kind: entry.type === 'OPEN' ? item.sourceType === 'OPENING_BALANCE' ? 'OPENING' : item.settlementType === 'ADVANCE' ? 'ADJUSTMENT' : 'PURCHASE' : entry.type === 'PAYMENT' ? 'PAYMENT' : 'ADJUSTMENT',
                amount: amount.toString(), documentNo: invoice?.invoiceNo ?? item.legacyReference ?? 'Công nợ nhập tay',
                description: entry.type === 'OPEN' ? item.sourceType === 'OPENING_BALANCE' ? 'Nhập số dư đầu kỳ' : invoice ? `Mua hàng · ${order?.orderNo ?? invoice.invoiceNo}` : item.note ?? 'Ghi nhận công nợ' : entry.type === 'PAYMENT' ? 'Thanh toán nhà cung cấp' : 'Điều chỉnh / đảo ghi nhận',
                sourceHref: invoice ? `/purchase-invoices/${invoice.id}` : undefined, banks,
            })
        }
        for (const payment of data.payments) {
            const request = payment.paymentRequest
            const order = request.purchaseOrder
            if (request.supplierInvoiceId || order.bizType !== 'COMMERCIAL' || dateOnly(payment.paidAt) > query.dateTo) continue
            if (order.currency !== 'VND') {
                issues.push({ supplier: order.supplier, legalEntity: entityRef(order.legalEntity), currency: order.currency, documentNo: request.requestNo ?? order.orderNo, message: 'Khoản ứng trước lưu bằng VND; cần đủ tỷ giá để quy đổi sang loại tiền báo cáo. Chưa cộng khoản này.', sourceHref: orderHref(order) })
                continue
            }
            events.push({ id: `advance:${payment.id}`, date: dateOnly(payment.paidAt), supplier: order.supplier, legalEntity: entityRef(order.legalEntity), currency: order.currency,
                kind: 'PAYMENT', amount: dec(payment.amountVnd).negated().toString(), documentNo: request.requestNo ?? order.orderNo,
                description: `Thanh toán / ứng trước · ${order.orderNo}`, sourceHref: orderHref(order), banks: payment.reconciliations.map((link) => bankRef(link.bankTransaction)),
            })
        }
        for (const order of data.termOrders) {
            const base = { supplier: order.supplier, legalEntity: entityRef(order.legalEntity), currency: 'VND', sourceHref: orderHref(order) }
            // TERM already posted as an AP invoice must not also be counted from its pricing sheet.
            if (!invoiceOrders.has(order.id)) {
                let previous = dec(0)
                const doc = order.termOrderDocuments[0]
                let hasBasis = false
                const firstFinalDate = order.pricingRuns.find((run) => run.stages[0]?.totalAmountVnd != null)?.postedAt
                if (doc && doc.updatedAt < toExclusiveAt && dateOnly(doc.documentDate) <= query.dateTo && (!firstFinalDate || vnDateKey(firstFinalDate) >= dateOnly(doc.documentDate))) {
                    previous = dec(doc.totalAmountVnd)
                    hasBasis = true
                    events.push({ ...base, id: `term-doc:${doc.id}`, date: dateOnly(doc.documentDate), kind: 'PURCHASE', amount: previous.toString(), documentNo: doc.documentNo, description: `Mua TERM · ${order.orderNo} · tạm tính theo đơn đã lưu`, provisional: true, banks: [] })
                }
                for (const run of order.pricingRuns) {
                    const final = run.stages[0]
                    if (final?.totalAmountVnd == null || !run.postedAt) continue
                    const amount = dec(final.totalAmountVnd)
                    events.push({ ...base, id: `term-final:${run.id}`, date: vnDateKey(run.postedAt), kind: hasBasis ? 'ADJUSTMENT' : 'PURCHASE', amount: amount.minus(previous).toString(), documentNo: order.orderNo, description: `${hasBasis ? 'Điều chỉnh' : 'Mua TERM'} theo giá chính thức · lần ${run.version}`, banks: [] })
                    previous = amount
                    hasBasis = true
                }
                if (!hasBasis && order.status !== 'DRAFT' && order.status !== 'CANCELLED') issues.push({ ...base, documentNo: order.orderNo, message: doc ? 'Chứng từ tạm đã thay đổi hoặc nằm sau kỳ báo cáo; cần kiểm tra lịch sử trước khi tính công nợ kỳ này.' : 'Chưa có đơn tạm đã lưu hoặc bảng giá chính thức đã chốt; chưa tính tiền mua.', })
            }
            for (const instruction of order.termBankInstructions) {
                const bank = instruction.bankTransaction!
                if (bank.txnDate >= toExclusiveAt) continue
                const coverageKey = `${order.id}:${bank.id}`
                const coverage = Prisma.Decimal.max(bankCoverage.get(coverageKey) ?? 0, 0)
                const covered = Prisma.Decimal.min(instruction.amountVnd, coverage)
                bankCoverage.set(coverageKey, coverage.minus(covered))
                const amount = dec(instruction.amountVnd).minus(covered)
                if (amount.isZero()) continue
                events.push({ ...base, id: `term-paid:${instruction.id}`, date: vnDateKey(bank.txnDate), kind: 'PAYMENT', amount: amount.negated().toString(), documentNo: instruction.instructionNo ?? order.orderNo, description: `Thanh toán TERM · ${order.orderNo}`, banks: [bankRef(bank)] })
            }
            for (const refund of order.termSettlementAdjustments) {
                if (refund.adjustmentType !== 'REFUND' || !refund.receivedAt || !refund.receivedAmountVnd || dateOnly(refund.receivedAt) > query.dateTo) continue
                events.push({ ...base, id: `term-refund:${refund.id}`, date: dateOnly(refund.receivedAt), kind: 'ADJUSTMENT', amount: dec(refund.receivedAmountVnd).toString(), documentNo: refund.documentNo ?? order.orderNo, description: `NCC hoàn lại tiền đã trả · ${order.orderNo}`, banks: refund.bankTransaction ? [bankRef(refund.bankTransaction)] : [] })
            }
        }
        for (const order of data.pendingOrders) issues.push({ supplier: order.supplier, legalEntity: entityRef(order.legalEntity), currency: order.currency, documentNo: order.orderNo, message: 'Chưa có hóa đơn NCC ghi sổ; tiền mua chưa vào công nợ. Khoản đã chi vẫn được theo dõi là ứng trước.', sourceHref: orderHref(order) })
        const report = summarizePayables(events, issues, query)
        const page = query.page ?? 1
        const pageSize = query.pageSize ?? 30
        return {
            dateFrom: report.dateFrom, dateTo: report.dateTo, currency, generatedAt: new Date().toISOString(),
            rows: (allRows ? report.rows : report.rows.slice((page - 1) * pageSize, page * pageSize)).map((row) => ({ ...row, movements: allRows || query.supplierPartyId ? row.movements : [] })),
            totals: report.totals, issues: report.issues,
            meta: { page, pageSize, total: report.rows.length },
            legalEntities: data.entities.map(entityRef),
        }
    }
}
