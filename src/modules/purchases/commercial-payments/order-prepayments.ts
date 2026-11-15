import { randomUUID } from 'crypto'
import {
    PayableEntryType,
    PayableOpenItemStatus,
    Prisma,
    PurchaseBizType,
    SupplierInvoiceStatus,
} from '@prisma/client'

type Tx = Prisma.TransactionClient

/**
 * Đơn mua thương mại lô: đề nghị thanh toán lập theo ĐƠN (không gắn hóa đơn), chi trước khi có
 * hóa đơn NCC. Tiền đã chi nằm chờ ở đơn và tự trừ dần vào công nợ các hóa đơn đã ghi sổ của đơn,
 * hóa đơn cũ trước. Mỗi lần trừ là một bút PAYMENT trên công nợ hóa đơn với khóa
 * `commercial-prepay:<paymentId>:<uuid>`; gỡ lần chi thì đảo bằng bút REVERSAL `<khóa>:reversal`.
 */
export const PREPAY_KEY_PREFIX = 'commercial-prepay:'

const ZERO = new Prisma.Decimal(0)

type OrderLineAmount = {
    orderedQty: Prisma.Decimal | number | string | null
    unitPrice?: Prisma.Decimal | number | string | null
    discountAmount?: Prisma.Decimal | number | string | null
    taxRate?: Prisma.Decimal | number | string | null
}

/** Tổng thanh toán của đơn: SL × (đơn giá − chiết khấu/đv) × (1 + thuế), làm tròn đồng. */
export function orderPayableAmount(lines: OrderLineAmount[]) {
    return lines
        .reduce((sum, line) => {
            const qty = new Prisma.Decimal(line.orderedQty ?? 0)
            const net = Prisma.Decimal.max(
                new Prisma.Decimal(line.unitPrice ?? 0).minus(line.discountAmount ?? 0),
                0,
            )
            const tax = new Prisma.Decimal(line.taxRate ?? 0).dividedBy(100).plus(1)
            return sum.plus(qty.times(net).times(tax))
        }, ZERO)
        .toDecimalPlaces(0)
}

/** Lấy mã lần chi từ khóa bút trừ công nợ (`commercial-prepay:<paymentId>:...`). */
export function prepayPaymentIdOf(idempotencyKey: string) {
    return idempotencyKey.slice(PREPAY_KEY_PREFIX.length).split(':')[0]
}

/** Số tiền trả trước đã trừ vào hóa đơn: −Σ amountDelta của các bút trả trước (đã tính đảo). */
export function appliedPrepayAmount(entries: { idempotencyKey: string; amountDelta: Prisma.Decimal }[]) {
    return entries
        .filter((entry) => entry.idempotencyKey.startsWith(PREPAY_KEY_PREFIX))
        .reduce((sum, entry) => sum.minus(entry.amountDelta), ZERO)
}

async function lockOrder(tx: Tx, purchaseOrderId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ap-order:${purchaseOrderId}`}))`
}

/**
 * Trừ phần tiền trả trước chưa dùng của đơn vào công nợ các hóa đơn đã ghi sổ còn nợ.
 * Gọi sau khi ghi nhận / gỡ lần chi theo đơn, ghi sổ hoặc hủy hóa đơn NCC của đơn.
 */
export async function applyOrderPrepayments(tx: Tx, purchaseOrderId: string) {
    await lockOrder(tx, purchaseOrderId)

    const payments = await tx.paymentRequestPayment.findMany({
        where: {
            paymentRequest: {
                purchaseOrderId,
                supplierInvoiceId: null,
                purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL },
            },
        },
        orderBy: [{ paidAt: 'asc' }, { createdAt: 'asc' }],
        select: { id: true, amountVnd: true },
    })
    if (!payments.length) return

    const invoices = await tx.supplierInvoice.findMany({
        where: {
            purchaseOrderId,
            status: SupplierInvoiceStatus.POSTED,
            openItem: { isNot: null },
        },
        orderBy: [{ invoiceDate: 'asc' }, { createdAt: 'asc' }],
        select: { openItem: { select: { id: true } } },
    })
    const openItemIds = invoices.map((invoice) => invoice.openItem!.id)
    if (!openItemIds.length) return

    // Cùng khóa với ghi nhận chi theo hóa đơn để hai bên không cùng sửa một công nợ.
    for (const id of [...openItemIds].sort()) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ap:${id}`}))`
    }

    const appliedEntries = await tx.payableLedgerEntry.findMany({
        where: {
            idempotencyKey: { startsWith: PREPAY_KEY_PREFIX },
            openItem: {
                status: { not: PayableOpenItemStatus.VOIDED },
                invoice: { purchaseOrderId },
            },
        },
        select: { idempotencyKey: true, amountDelta: true },
    })
    const appliedByPayment = new Map<string, Prisma.Decimal>()
    for (const entry of appliedEntries) {
        const paymentId = prepayPaymentIdOf(entry.idempotencyKey)
        appliedByPayment.set(paymentId, (appliedByPayment.get(paymentId) ?? ZERO).minus(entry.amountDelta))
    }

    const openItems = await tx.payableOpenItem.findMany({
        where: {
            id: { in: openItemIds },
            status: { in: [PayableOpenItemStatus.OPEN, PayableOpenItemStatus.PARTIALLY_SETTLED] },
            outstandingAmount: { gt: 0 },
        },
    })
    const queue = openItemIds
        .map((id) => openItems.find((item) => item.id === id))
        .filter((item): item is NonNullable<typeof item> => !!item)
        .map((item) => ({ item, outstanding: new Prisma.Decimal(item.outstandingAmount) }))
    if (!queue.length) return

    const now = new Date()
    for (const payment of payments) {
        let unapplied = new Prisma.Decimal(payment.amountVnd).minus(appliedByPayment.get(payment.id) ?? ZERO)
        for (const target of queue) {
            if (unapplied.lessThanOrEqualTo(0)) break
            if (target.outstanding.lessThanOrEqualTo(0)) continue
            const amount = Prisma.Decimal.min(unapplied, target.outstanding)
            await tx.payableLedgerEntry.create({
                data: {
                    openItemId: target.item.id,
                    type: PayableEntryType.PAYMENT,
                    amountDelta: amount.negated(),
                    idempotencyKey: `${PREPAY_KEY_PREFIX}${payment.id}:${randomUUID()}`,
                    effectiveAt: now,
                },
            })
            target.outstanding = target.outstanding.minus(amount)
            unapplied = unapplied.minus(amount)
        }
    }

    for (const target of queue) {
        if (target.outstanding.equals(target.item.outstandingAmount)) continue
        await tx.payableOpenItem.update({
            where: { id: target.item.id },
            data: {
                outstandingAmount: target.outstanding,
                status: target.outstanding.lessThanOrEqualTo(0)
                    ? PayableOpenItemStatus.SETTLED
                    : PayableOpenItemStatus.PARTIALLY_SETTLED,
                version: { increment: 1 },
            },
        })
    }
}

/**
 * Gỡ phần một lần chi theo đơn đã trừ vào hóa đơn: đảo từng bút, trả lại công nợ hóa đơn.
 * Công nợ đã hủy (hóa đơn hủy) thì bỏ qua vì không còn số dư.
 */
export async function reversePrepayment(tx: Tx, purchaseOrderId: string, paymentId: string) {
    await lockOrder(tx, purchaseOrderId)
    const entries = await tx.payableLedgerEntry.findMany({
        where: {
            idempotencyKey: { startsWith: `${PREPAY_KEY_PREFIX}${paymentId}:` },
            type: PayableEntryType.PAYMENT,
            reversedBy: { is: null },
            openItem: { status: { not: PayableOpenItemStatus.VOIDED } },
        },
        include: { openItem: true },
    })
    for (const id of [...new Set(entries.map((entry) => entry.openItemId))].sort()) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ap:${id}`}))`
    }
    const now = new Date()
    const restored = new Map<string, Prisma.Decimal>()
    for (const entry of entries) {
        const amount = entry.amountDelta.negated()
        await tx.payableLedgerEntry.create({
            data: {
                openItemId: entry.openItemId,
                type: PayableEntryType.REVERSAL,
                amountDelta: amount,
                reversalOfId: entry.id,
                idempotencyKey: `${entry.idempotencyKey}:reversal`,
                effectiveAt: now,
            },
        })
        restored.set(entry.openItemId, (restored.get(entry.openItemId) ?? ZERO).plus(amount))
    }
    for (const [openItemId, amount] of restored) {
        const item = await tx.payableOpenItem.findUniqueOrThrow({ where: { id: openItemId } })
        const outstanding = new Prisma.Decimal(item.outstandingAmount).plus(amount)
        await tx.payableOpenItem.update({
            where: { id: openItemId },
            data: {
                outstandingAmount: outstanding,
                status: outstanding.greaterThanOrEqualTo(item.originalAmount)
                    ? PayableOpenItemStatus.OPEN
                    : PayableOpenItemStatus.PARTIALLY_SETTLED,
                version: { increment: 1 },
            },
        })
    }
}
