import { Prisma, SalesInvoiceDocumentType, SalesInvoiceStatus } from '@prisma/client'
import { SalesInvoicesService } from './sales-invoices.service'
import { SalesInvoiceRegisterService } from './sales-invoice-register.service'

const D = (value: number | string) => new Prisma.Decimal(value)

function service(prisma: any, receivables: any = {}) {
    return new SalesInvoicesService(
        prisma,
        {} as any,
        { record: jest.fn() } as any,
        receivables,
        { emit: jest.fn() } as any,
        {} as any,
        {} as any,
    ) as any
}

describe('Hóa đơn thay thế: chuyển công nợ', () => {
    const items = (rows: Array<[number, number, number, string]>) =>
        rows.map(([installmentNo, original, outstanding, due]) => ({
            id: `item-${installmentNo}`,
            installmentNo,
            originalAmount: D(original),
            outstandingAmount: D(outstanding),
            dueDate: new Date(due),
        }))

    it('giữ đúng từng đợt; phần tăng dồn vào đợt cuối', async () => {
        const db = { receivableOpenItem: { findMany: jest.fn().mockResolvedValue(items([[1, 100, 40, '2026-10-01'], [2, 100, 100, '2026-11-01']])) } }
        const plan = await service(db).replacementReceivablePlan(db, 'old', D(230), null)
        expect(plan.rows.map((row: any) => [row.installmentNo, row.amount.toString()])).toEqual([
            [1, '40'],
            [2, '130'],
        ])
    })

    it('phần giảm trừ từ đợt đến hạn muộn nhất trước, đợt về 0 thì bỏ', async () => {
        const db = { receivableOpenItem: { findMany: jest.fn().mockResolvedValue(items([[1, 100, 100, '2026-10-01'], [2, 100, 100, '2026-11-01']])) } }
        const plan = await service(db).replacementReceivablePlan(db, 'old', D(80), null)
        expect(plan.rows.map((row: any) => [row.installmentNo, row.amount.toString()])).toEqual([[1, '80']])
    })

    it('chặn khi khách đã trả nhiều hơn hóa đơn thay thế', async () => {
        const db = { receivableOpenItem: { findMany: jest.fn().mockResolvedValue(items([[1, 200, 50, '2026-10-01']])) } }
        await expect(service(db).replacementReceivablePlan(db, 'old', D(100), null)).rejects.toThrow('đã trả')
    })

    it('phát hành xong: hóa đơn cũ thành REPLACED, đóng phần còn nợ, mở nợ mới cho hóa đơn thay thế', async () => {
        const tx: any = {
            $executeRaw: jest.fn(),
            salesInvoice: {
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                findUniqueOrThrow: jest.fn().mockResolvedValue({ invoiceNoInternal: 'HD-OLD', misaInvoiceNo: '0000101' }),
            },
            receivableOpenItem: {
                // Hóa đơn cũ có một đợt; hóa đơn mới chưa có khoản phải thu nào.
                findMany: jest.fn().mockImplementation(({ where }: any) =>
                    Promise.resolve(where.salesInvoiceId === 'old' ? items([[1, 220, 120, '2026-11-01']]) : []),
                ),
                update: jest.fn(),
            },
            receivableLedgerEntry: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
        }
        const receivables = { openItemForOrder: jest.fn() }
        const svc = service({}, receivables)
        const moved = await svc.applyReplacement(
            tx,
            {
                id: 'new',
                originalInvoiceId: 'old',
                invoiceNoInternal: 'HD-NEW',
                grandTotal: D(215.6),
                currency: 'VND',
                legalEntityId: 'le',
                customerPartyId: 'c',
                dueDate: null,
            },
            new Date('2026-11-20'),
            { userId: 'acc' },
        )
        expect(moved).toBe(true)
        expect(tx.salesInvoice.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: 'old', status: SalesInvoiceStatus.ISSUED },
                data: expect.objectContaining({ status: SalesInvoiceStatus.REPLACED }),
            }),
        )
        // Khách đã trả 100 → khoản cũ SETTLED, không mất lịch sử thu tiền.
        expect(tx.receivableOpenItem.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ outstandingAmount: 0, status: 'SETTLED' }) }),
        )
        expect(tx.receivableLedgerEntry.create.mock.calls[0][0].data.amountDelta.toString()).toBe('-120')
        // Còn phải thu mới = 215.6 − 100 đã trả.
        expect(receivables.openItemForOrder.mock.calls[0][1].amount.toString()).toBe('115.6')
        expect(receivables.openItemForOrder.mock.calls[0][1].salesInvoiceId).toBe('new')
    })
})

describe('Hóa đơn thay thế: bảng kê', () => {
    const line = (invoice: any, overrides: any = {}) => ({
        id: `line-${invoice.id}`,
        lineNo: 1,
        description: 'Dầu DO',
        uom: 'lít',
        qty: D(10000),
        unitPrice: D(20000),
        taxRate: D(0.1),
        taxRateName: '10%',
        netAmount: D(200000000),
        taxAmount: D(20000000),
        lineTotal: D(220000000),
        adjustsQty: false,
        product: { code: 'DO' },
        orderLine: { salesOrder: { id: 'so', orderNo: 'DH01' } },
        invoice: {
            invoiceNoInternal: invoice.id,
            misaSerial: 'C26TAA',
            misaTemplateNo: '1',
            adjustmentDirection: null,
            buyerName: 'KH A',
            buyerTaxCode: '0100',
            customer: { id: 'c', code: 'KHA' },
            originalInvoice: null,
            corrections: [],
            ...invoice,
        },
        ...overrides,
    })

    it('kỳ cũ giữ số, kỳ mới ra phần chênh, gộp hai kỳ bằng hóa đơn hiệu lực', async () => {
        const old = {
            id: 'old',
            misaInvoiceNo: '0000101',
            invoiceDate: new Date('2026-10-05'),
            documentType: SalesInvoiceDocumentType.ORIGINAL,
            status: SalesInvoiceStatus.REPLACED,
            corrections: [{ id: 'new', misaInvoiceNo: '0000151', invoiceNoInternal: 'new', invoiceDate: new Date('2026-11-20') }],
        }
        const replacement = {
            id: 'new',
            misaInvoiceNo: '0000151',
            invoiceDate: new Date('2026-11-20'),
            documentType: SalesInvoiceDocumentType.REPLACEMENT,
            status: SalesInvoiceStatus.ISSUED,
            originalInvoice: { id: 'old', misaInvoiceNo: '0000101', invoiceNoInternal: 'old', invoiceDate: new Date('2026-10-05') },
        }
        const oldLine = line(old)
        const newLine = line(replacement, { qty: D(9800), netAmount: D(196000000), taxAmount: D(19600000), lineTotal: D(215600000) })
        const inRange = (date: Date, from: string, to: string) => date >= new Date(from) && date <= new Date(to)

        const run = async (from: string, to: string) => {
            const prisma: any = {
                salesInvoiceLine: {
                    findMany: jest.fn().mockImplementation(({ where }: any) => {
                        // Truy vấn thứ hai là dòng ghi giảm: hóa đơn REPLACED có hóa đơn thay thế trong kỳ.
                        if (where.invoice.status === SalesInvoiceStatus.REPLACED) {
                            return Promise.resolve(inRange(replacement.invoiceDate, from, to) ? [oldLine] : [])
                        }
                        return Promise.resolve([oldLine, newLine].filter((row) => inRange(row.invoice.invoiceDate, from, to)))
                    }),
                },
            }
            return new SalesInvoiceRegisterService(prisma).list({ dateFrom: from, dateTo: to })
        }

        const october = await run('2026-10-01', '2026-10-31')
        expect(october.totals.lineTotal).toBe(220000000)
        expect(october.rows[0].related).toContain('Bị thay thế bởi HĐ 0000151')

        const november = await run('2026-11-01', '2026-11-30')
        expect(november.totals.lineTotal).toBe(-4400000)
        expect(november.rows.map((row) => row.rowKind)).toEqual(['REPLACED_REVERSAL', 'INVOICE'])
        expect(november.totals.invoiceCount).toBe(1)

        const both = await run('2026-10-01', '2026-11-30')
        expect(both.totals.lineTotal).toBe(215600000)
        expect(both.totals.qty).toBe(9800)
    })
})

describe('Hóa đơn thay thế: ghi nhận lại sau một lần ghi nhầm đã được đảo', () => {
    it('đợt đã bị dòng cũ (đã hủy) chiếm thì dùng số kế tiếp; bút cũ đã đảo thì ghi bút mới khóa đánh số', async () => {
        const tx: any = {
            $executeRaw: jest.fn(),
            salesInvoice: {
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                findUniqueOrThrow: jest.fn().mockResolvedValue({ invoiceNoInternal: 'HD-OLD', misaInvoiceNo: '0000101' }),
            },
            receivableOpenItem: {
                findMany: jest.fn().mockImplementation(({ where }: any) =>
                    Promise.resolve(
                        where.salesInvoiceId === 'old'
                            ? [{ id: 'old-1', installmentNo: 1, originalAmount: D(100), outstandingAmount: D(100), dueDate: null }]
                            : [{ installmentNo: 1 }],
                    ),
                ),
                update: jest.fn(),
            },
            receivableLedgerEntry: {
                findMany: jest.fn().mockResolvedValue([{ id: 'e1', reversedBy: { id: 'r1' } }]),
                create: jest.fn(),
            },
        }
        const receivables = { openItemForOrder: jest.fn() }
        await service({}, receivables).applyReplacement(
            tx,
            { id: 'new', originalInvoiceId: 'old', invoiceNoInternal: 'HD-NEW', grandTotal: D(90), currency: 'VND', legalEntityId: 'le', customerPartyId: 'c', dueDate: null },
            new Date(),
            { userId: 'acc' },
        )
        expect(tx.receivableLedgerEntry.create.mock.calls[0][0].data.idempotencyKey).toBe('receivable-invoice-replaced:new:old-1:2')
        expect(receivables.openItemForOrder.mock.calls[0][1].installmentNo).toBe(2)
    })
})
