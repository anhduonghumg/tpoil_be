import { PayableEntryType, PayableOpenItemStatus, Prisma } from '@prisma/client'
import {
    appliedPrepayAmount,
    applyOrderPrepayments,
    orderPayableAmount,
    prepayPaymentIdOf,
    reversePrepayment,
} from './order-prepayments'

const D = (value: number | string) => new Prisma.Decimal(value)

type Item = { id: string; originalAmount: Prisma.Decimal; outstandingAmount: Prisma.Decimal; status: PayableOpenItemStatus }
type Entry = { id: string; openItemId: string; type: PayableEntryType; amountDelta: Prisma.Decimal; idempotencyKey: string; reversalOfId?: string | null }

/** Giả lập đủ các lệnh Prisma mà order-prepayments dùng, dữ liệu nằm trong bộ nhớ. */
function fakeTx(state: { payments: { id: string; amountVnd: Prisma.Decimal }[]; items: Item[]; entries: Entry[] }) {
    let seq = 0
    const activeItem = (id: string) => state.items.find((item) => item.id === id)!
    return {
        $executeRaw: jest.fn(async () => 0),
        paymentRequestPayment: { findMany: jest.fn(async () => state.payments) },
        supplierInvoice: {
            findMany: jest.fn(async () =>
                state.items.filter((item) => item.status !== PayableOpenItemStatus.VOIDED).map((item) => ({ openItem: { id: item.id } })),
            ),
        },
        payableOpenItem: {
            findMany: jest.fn(async ({ where }: any) =>
                state.items.filter(
                    (item) =>
                        where.id.in.includes(item.id) &&
                        where.status.in.includes(item.status) &&
                        item.outstandingAmount.greaterThan(0),
                ),
            ),
            findUniqueOrThrow: jest.fn(async ({ where }: any) => activeItem(where.id)),
            update: jest.fn(async ({ where, data }: any) => {
                const item = activeItem(where.id)
                item.outstandingAmount = D(data.outstandingAmount)
                item.status = data.status
                return item
            }),
        },
        payableLedgerEntry: {
            findMany: jest.fn(async ({ where, include }: any) => {
                const prefix: string = where.idempotencyKey.startsWith
                return state.entries
                    .filter((entry) => entry.idempotencyKey.startsWith(prefix))
                    .filter((entry) => activeItem(entry.openItemId).status !== PayableOpenItemStatus.VOIDED)
                    .filter((entry) => !where.type || entry.type === where.type)
                    .filter((entry) => !where.reversedBy || !state.entries.some((other) => other.reversalOfId === entry.id))
                    .map((entry) => (include?.openItem ? { ...entry, openItem: activeItem(entry.openItemId) } : entry))
            }),
            create: jest.fn(async ({ data }: any) => {
                const entry = { id: `e${++seq}`, ...data, amountDelta: D(data.amountDelta) }
                state.entries.push(entry)
                return entry
            }),
        },
    } as unknown as Prisma.TransactionClient
}

const openItem = (id: string, amount: number): Item => ({
    id,
    originalAmount: D(amount),
    outstandingAmount: D(amount),
    status: PayableOpenItemStatus.OPEN,
})

describe('order-prepayments', () => {
    it('tính tổng đơn theo chiết khấu trên từng đơn vị, gồm thuế, làm tròn đồng', () => {
        expect(orderPayableAmount([{ orderedQty: 1_000_000, unitPrice: 24_230, discountAmount: 100, taxRate: 0 }]).toNumber()).toBe(
            24_130_000_000,
        )
        expect(orderPayableAmount([{ orderedQty: 3, unitPrice: 1000.5, discountAmount: 0.5, taxRate: 10 }]).toNumber()).toBe(3300)
    })

    it('đọc mã lần chi và số đã trừ từ các bút trả trước', () => {
        expect(prepayPaymentIdOf('commercial-prepay:p1:abc')).toBe('p1')
        expect(
            appliedPrepayAmount([
                { idempotencyKey: 'commercial-prepay:p1:a', amountDelta: D(-70) },
                { idempotencyKey: 'commercial-prepay:p1:a:reversal', amountDelta: D(20) },
                { idempotencyKey: 'invoice:x:open', amountDelta: D(500) },
            ]).toNumber(),
        ).toBe(50)
    })

    it('chi trước khi có hóa đơn: không trừ gì, hóa đơn về thì trừ, hóa đơn cũ trước', async () => {
        const state = { payments: [{ id: 'p1', amountVnd: D(150) }], items: [] as Item[], entries: [] as Entry[] }
        await applyOrderPrepayments(fakeTx(state), 'o1')
        expect(state.entries).toHaveLength(0)

        state.items.push(openItem('i1', 100), openItem('i2', 100))
        await applyOrderPrepayments(fakeTx(state), 'o1')
        expect(state.items.map((item) => [item.outstandingAmount.toNumber(), item.status])).toEqual([
            [0, PayableOpenItemStatus.SETTLED],
            [50, PayableOpenItemStatus.PARTIALLY_SETTLED],
        ])

        // Chạy lại không trừ trùng.
        await applyOrderPrepayments(fakeTx(state), 'o1')
        expect(state.items[1].outstandingAmount.toNumber()).toBe(50)
        expect(state.entries).toHaveLength(2)
    })

    it('gỡ lần chi trả lại công nợ; lần chi khác còn dư thì bù vào', async () => {
        const state = {
            payments: [
                { id: 'p1', amountVnd: D(100) },
                { id: 'p2', amountVnd: D(80) },
            ],
            items: [openItem('i1', 150)],
            entries: [] as Entry[],
        }
        await applyOrderPrepayments(fakeTx(state), 'o1')
        expect(state.items[0].outstandingAmount.toNumber()).toBe(0) // p1 100 + p2 50, p2 dư 30

        await reversePrepayment(fakeTx(state), 'o1', 'p1')
        expect(state.items[0].outstandingAmount.toNumber()).toBe(100)
        state.payments = state.payments.filter((payment) => payment.id !== 'p1')
        await applyOrderPrepayments(fakeTx(state), 'o1')
        expect(state.items[0].outstandingAmount.toNumber()).toBe(70)
        expect(state.items[0].status).toBe(PayableOpenItemStatus.PARTIALLY_SETTLED)
    })

    it('hóa đơn bị hủy: tiền đã trừ vào nó quay về đơn và trừ vào hóa đơn khác', async () => {
        const state = { payments: [{ id: 'p1', amountVnd: D(100) }], items: [openItem('i1', 100)], entries: [] as Entry[] }
        await applyOrderPrepayments(fakeTx(state), 'o1')
        state.items[0].status = PayableOpenItemStatus.VOIDED
        state.items[0].outstandingAmount = D(0)
        state.items.push(openItem('i2', 100))
        await applyOrderPrepayments(fakeTx(state), 'o1')
        expect(state.items[1].outstandingAmount.toNumber()).toBe(0)
        expect(state.items[1].status).toBe(PayableOpenItemStatus.SETTLED)
    })
})
