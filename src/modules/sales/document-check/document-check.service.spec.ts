import { ConflictException } from '@nestjs/common'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { DocumentSigningService } from 'src/modules/document-signing/document-signing.service'
import { SalesConsignmentStatementService } from '../sales-consignment-statement.service'
import { DocumentCheckService, itemOutcome } from './document-check.service'
import { qrPayload, stampPrintQrs } from './paper-qr'

// Đóng mã QR thật cần PDF thật (có test riêng ở paper-qr.spec): ở đây chỉ ghi lại lời gọi.
jest.mock('./paper-qr', () => {
    const actual = jest.requireActual('./paper-qr')
    return { ...actual, stampPrintQrs: jest.fn(async (pdf: Buffer) => Buffer.concat([pdf, Buffer.from('+QR')])) }
})
const PDF = { buffer: Buffer.from('pdf') }

const base = { version: 1, printedVersion: null, paperReceivedVersion: null, digitalState: null, digitalCurrent: false }

describe('itemOutcome — một tờ đủ / khác nội dung', () => {
    it('is complete by paper only when the received copy is the current version', () => {
        expect(itemOutcome({ ...base, printedVersion: 1, paperReceivedVersion: 1 })).toEqual({ complete: true, completeChannel: 'PAPER', stale: false })
        expect(itemOutcome({ ...base, version: 2, printedVersion: 1, paperReceivedVersion: 1 })).toEqual({ complete: false, completeChannel: null, stale: true })
    })

    it('is complete by digital signing only when the company copy matches the current content', () => {
        expect(itemOutcome({ ...base, digitalState: 'BUYER_SIGNED', digitalCurrent: true })).toMatchObject({ complete: true, completeChannel: 'DIGITAL' })
        expect(itemOutcome({ ...base, digitalState: 'BUYER_SIGNED', digitalCurrent: false })).toMatchObject({ complete: false, stale: true })
    })

    it('a pending digital copy or a fresh print is neither complete nor stale', () => {
        expect(itemOutcome({ ...base, digitalState: 'PENDING' })).toEqual({ complete: false, completeChannel: null, stale: false })
        expect(itemOutcome({ ...base, printedVersion: 1 })).toEqual({ complete: false, completeChannel: null, stale: false })
    })
})

describe('DocumentCheckService', () => {
    const tx = { documentCheckItem: { update: jest.fn() }, documentCheckEvent: { create: jest.fn() } }
    const db = {
        salesOrder: { findMany: jest.fn() },
        salesInvoice: { findMany: jest.fn() },
        party: { findUnique: jest.fn() },
        customerOwnerChange: { findMany: jest.fn() },
        documentCheckSet: { upsert: jest.fn(), update: jest.fn(), findUniqueOrThrow: jest.fn(), updateMany: jest.fn() },
        documentCheckItem: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
        documentCheckEvent: { create: jest.fn(), createMany: jest.fn(), deleteMany: jest.fn(), findMany: jest.fn() },
        signingDocument: { findMany: jest.fn() },
        user: { findMany: jest.fn() },
        $transaction: jest.fn(),
    }
    const resolve = jest.fn()
    const signing = { provider: () => ({ resolve }) }
    const consignment = { buildData: jest.fn() }
    const service = new DocumentCheckService(
        db as unknown as PrismaService,
        signing as unknown as DocumentSigningService,
        consignment as unknown as SalesConsignmentStatementService,
    )
    const item = (over: Record<string, unknown> = {}) => ({
        id: 'item-1',
        setId: 'set-1',
        kind: 'RETAIL_ORDER',
        sourceType: 'SALES_ORDER',
        sourceKey: 'order-1',
        documentNo: 'BH001',
        documentDate: new Date('2026-11-05T00:00:00Z'),
        active: true,
        contentHash: 'c1',
        version: 1,
        signHash: 's1',
        printCount: 0,
        printedVersion: null,
        lastPrintedAt: null,
        lastPrintedById: null,
        mailedAt: null,
        paperReceivedAt: null,
        paperReceivedVersion: null,
        digitalState: null,
        digitalSellerId: null,
        digitalCurrent: false,
        complete: false,
        completeChannel: null,
        stale: false,
        ...over,
    })

    beforeEach(() => {
        jest.resetAllMocks()
        db.$transaction.mockImplementation((arg: unknown) => (typeof arg === 'function' ? (arg as (t: typeof tx) => unknown)(tx) : Promise.all(arg as unknown[])))
        db.documentCheckSet.upsert.mockResolvedValue({ id: 'set-1' })
        db.documentCheckSet.findUniqueOrThrow.mockResolvedValue({ id: 'set-1' })
        db.signingDocument.findMany.mockResolvedValue([])
        db.user.findMany.mockResolvedValue([])
        db.documentCheckEvent.createMany.mockResolvedValue({ count: 0 })
        consignment.buildData.mockResolvedValue({ hasConsignment: false, deliveries: [] })
        db.salesInvoice.findMany.mockResolvedValue([])
        db.customerOwnerChange.findMany.mockResolvedValue([])
        db.party.findUnique.mockResolvedValue({ salesOwnerEmpId: 'emp-now', accountingOwnerEmpId: 'kt-now', documentOwnerEmpId: null })
        jest.mocked(stampPrintQrs).mockImplementation(async (pdf: Buffer) => Buffer.concat([pdf, Buffer.from('+QR')]))
    })

    describe('refresh', () => {
        it('registers approved orders, skips drafts, and bumps the version when an order changes after printing', async () => {
            db.salesOrder.findMany.mockResolvedValue([
                { id: 'order-1', status: 'WAREHOUSE_PROCESSING', kind: 'SINGLE' },
                { id: 'order-2', status: 'DRAFT', kind: 'SINGLE' },
            ])
            db.documentCheckItem.findMany
                .mockResolvedValueOnce([{ id: 'item-1', sourceType: 'SALES_ORDER', sourceKey: 'order-1', active: true }]) // tờ có sẵn trong bộ
                .mockResolvedValueOnce([item({ version: 2, printedVersion: 1, printCount: 1 })]) // recompute
            resolve.mockResolvedValue({ sourceKey: 'order-1', documentNo: 'BH001', documentDate: new Date('2026-11-05T00:00:00Z'), hash: 's2', contentHash: 'c2' })
            db.documentCheckItem.findUnique.mockResolvedValue(item({ printCount: 1, printedVersion: 1 }))

            await service.refresh('cus-1', '2026-11')

            expect(resolve).toHaveBeenCalledTimes(1)
            expect(db.documentCheckItem.update.mock.calls[0][0].data).toMatchObject({ version: 2, contentHash: 'c2', signHash: 's2' })
            expect(db.documentCheckEvent.createMany.mock.calls[0][0].data).toEqual([expect.objectContaining({ type: 'CONTENT_CHANGED', version: 2 })])
            // Bản đã in là phiên bản cũ → tờ "khác nội dung", bộ chưa đủ.
            expect(db.documentCheckSet.update.mock.calls.at(-1)![0].data).toMatchObject({ retailTotal: 1, retailDone: 0, staleCount: 1, autoStatus: 'INCOMPLETE' })
        })

        it('keeps a cancelled order but marks it no longer required', async () => {
            db.salesOrder.findMany.mockResolvedValue([{ id: 'order-1', status: 'CANCELLED', kind: 'SINGLE' }])
            db.documentCheckItem.findMany
                .mockResolvedValueOnce([{ id: 'item-1', sourceType: 'SALES_ORDER', sourceKey: 'order-1', active: true }])
                .mockResolvedValueOnce([item({ active: false })])
            await service.refresh('cus-1', '2026-11')
            expect(db.documentCheckItem.update).toHaveBeenCalledWith({ where: { id: 'item-1' }, data: { active: false } })
            expect(db.documentCheckEvent.create.mock.calls[0][0].data).toMatchObject({ type: 'DEACTIVATED' })
            expect(db.documentCheckSet.update.mock.calls.at(-1)![0].data).toMatchObject({ retailTotal: 0, autoStatus: 'NONE' })
        })

        it('adds the monthly delivery statement for a retail-only customer and counts a buyer-signed copy as complete', async () => {
            db.salesOrder.findMany.mockResolvedValue([])
            consignment.buildData.mockResolvedValue({ hasConsignment: false, deliveries: [{ qty: 1 }] })
            resolve.mockResolvedValue({ sourceKey: 'cus-1:2026-11', documentNo: 'BKGN_2026-11', documentDate: new Date('2026-11-30T00:00:00Z'), hash: 'sb', contentHash: 'cb' })
            db.documentCheckItem.findUnique.mockResolvedValue(null)
            const statement = item({ id: 'item-s', kind: 'DELIVERY_STATEMENT', sourceType: 'CONSIGNMENT_STATEMENT', sourceKey: 'cus-1:2026-11', signHash: 'sb' })
            db.documentCheckItem.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([statement])
            db.signingDocument.findMany.mockResolvedValue([
                { id: 'sd-1', status: 'SIGNED', sourceType: 'CONSIGNMENT_STATEMENT', sourceKey: 'cus-1:2026-11', sourceHash: 'sb', sentAt: new Date(), children: [{ status: 'VALID' }] },
            ])
            await service.refresh('cus-1', '2026-11')
            expect(db.documentCheckItem.create.mock.calls[0][0].data).toMatchObject({ kind: 'DELIVERY_STATEMENT', documentNo: 'BKGN_2026-11' })
            expect(db.documentCheckItem.update.mock.calls[0][0].data).toMatchObject({ digitalState: 'BUYER_SIGNED', digitalCurrent: true, complete: true, completeChannel: 'DIGITAL' })
            expect(db.documentCheckSet.update.mock.calls.at(-1)![0].data).toMatchObject({ statementTotal: 1, statementDone: 1, autoStatus: 'COMPLETE' })
        })
    })

    describe('người phụ trách của tháng', () => {
        const owners = () => db.documentCheckSet.update.mock.calls.map((call) => call[0].data).find((data) => 'salesOwnerEmpId' in data)
        beforeEach(() => {
            db.documentCheckItem.findMany.mockResolvedValue([])
            resolve.mockResolvedValue({ sourceKey: 'order-1', documentNo: 'BH001', documentDate: new Date('2026-05-05T00:00:00Z'), hash: 's', contentHash: 'c' })
            db.documentCheckItem.findUnique.mockResolvedValue(null)
        })

        it('takes the manager from the month orders and the accountant from their invoices, not today’s owners', async () => {
            db.salesOrder.findMany.mockResolvedValue([
                { id: 'o1', status: 'COMPLETED', kind: 'SINGLE', salesOwnerEmpId: 'linh' },
                { id: 'o2', status: 'COMPLETED', kind: 'SINGLE', salesOwnerEmpId: 'linh' },
                { id: 'o3', status: 'COMPLETED', kind: 'SINGLE', salesOwnerEmpId: 'son' },
                { id: 'o4', status: 'CANCELLED', kind: 'SINGLE', salesOwnerEmpId: 'son' },
            ])
            db.salesInvoice.findMany.mockResolvedValue([{ accountantEmployeeId: 'hien' }])
            await service.refresh('cus-1', '2026-05')
            expect(owners()).toEqual({ salesOwnerEmpId: 'linh', accountingOwnerEmpId: 'hien', documentOwnerEmpId: null })
            // Hóa đơn chỉ của đơn được theo dõi (bỏ đơn hủy).
            expect(db.salesInvoice.findMany.mock.calls[0][0].where.salesOrderId.in).toEqual(['o1', 'o2', 'o3'])
        })

        it('falls back to the owner history at month end, then to the current owner', async () => {
            db.salesOrder.findMany.mockResolvedValue([])
            db.customerOwnerChange.findMany.mockResolvedValue([
                { partyId: 'cus-1', role: 'SALES', employeeId: 'linh' },
                { partyId: 'cus-1', role: 'ACCOUNTING', employeeId: 'hien' },
                { partyId: 'cus-1', role: 'ACCOUNTING', employeeId: 'huong' },
            ])
            await service.refresh('cus-1', '2026-05')
            expect(owners()).toEqual({ salesOwnerEmpId: 'linh', accountingOwnerEmpId: 'huong', documentOwnerEmpId: null })
            // Lịch sử tra tại ngày cuối tháng 5.
            expect(db.customerOwnerChange.findMany.mock.calls[0][0].where.effectiveFrom.lte.toISOString().slice(0, 10)).toBe('2026-05-31')
        })

        it('lets a declared handover (even entered late, backdated) win over the person stored on the month orders', async () => {
            db.salesOrder.findMany.mockResolvedValue([{ id: 'o1', status: 'COMPLETED', kind: 'SINGLE', salesOwnerEmpId: 'linh' }])
            db.salesInvoice.findMany.mockResolvedValue([{ accountantEmployeeId: 'hien' }])
            db.customerOwnerChange.findMany.mockResolvedValue([
                { role: 'SALES', employeeId: 'linh', source: 'BACKFILL' },
                { role: 'SALES', employeeId: 'son', source: 'EDIT' }, // bàn giao từ 01/05, khai ngày 10/05
                { role: 'ACCOUNTING', employeeId: 'huong', source: 'BACKFILL' },
            ])
            await service.refresh('cus-1', '2026-05')
            // Kinh doanh: theo dòng khai; kế toán chỉ có mốc ban đầu → theo hóa đơn của tháng.
            expect(owners()).toMatchObject({ salesOwnerEmpId: 'son', accountingOwnerEmpId: 'hien' })
            expect(db.customerOwnerChange.findMany.mock.calls[0][0].where).toMatchObject({ cancelledAt: null })
        })
    })

    describe('in giấy', () => {
        const source = [{ sourceType: 'SALES_ORDER' as const, sourceKey: 'order-1' }]

        it('prints a first copy without asking and records print number 1', async () => {
            db.documentCheckItem.findMany.mockResolvedValueOnce([item()]).mockResolvedValue([item({ printCount: 1, printedVersion: 1 })])
            tx.documentCheckItem.update.mockResolvedValue({ printCount: 1, version: 1 })
            tx.documentCheckEvent.create.mockResolvedValue({ seq: 41 })
            const render = jest.fn().mockResolvedValue(PDF)
            const result = await service.paperPrint(source, { userId: 'u1' }, render)
            expect(tx.documentCheckEvent.create.mock.calls[0][0].data).toMatchObject({ type: 'PRINTED', printNo: 1, reason: null, internal: false })
            expect(tx.documentCheckItem.update.mock.calls[0][0].data).toMatchObject({ printedVersion: 1, lastPrintedById: 'u1' })
            // HTML của tờ được chèn dấu theo số lần in; PDF được đóng mã QR.
            const decorate = render.mock.calls[0][0] as (key: string, html: string) => string
            expect(decorate('order-1', '<html><body><p>x</p></body></html>')).toContain('TPQRMARK41X')
            expect(decorate('order-khac', '<body>y</body>')).toBe('<body>y</body>')
            expect(result.buffer.toString()).toBe('pdf+QR')
        })

        it('gives the print back when the PDF cannot be built', async () => {
            db.documentCheckItem.findMany.mockResolvedValue([item({ printCount: 1, printedVersion: 1 })])
            tx.documentCheckItem.update.mockResolvedValue({ printCount: 2, version: 1 })
            tx.documentCheckEvent.create.mockResolvedValue({ seq: 44 })
            db.documentCheckEvent.deleteMany.mockResolvedValue({ count: 1 })
            await expect(service.paperPrint(source, { userId: 'u1', reason: 'LOST_MAIL' }, async () => Promise.reject(new Error('Chrome lỗi')))).rejects.toThrow('Chrome lỗi')
            expect(db.documentCheckEvent.deleteMany).toHaveBeenCalledWith({ where: { seq: { in: [44] } } })
            const rollback = db.documentCheckItem.update.mock.calls.find((call) => call[0].data.printCount)
            expect(rollback?.[0].data).toMatchObject({ printCount: { decrement: 1 }, printedVersion: 1 })
        })

        it('asks for a reason before reprinting, with the earlier history, and does not render', async () => {
            db.documentCheckItem.findMany.mockResolvedValue([item({ printCount: 2, lastPrintedById: 'u9', mailedAt: new Date('2026-11-10T00:00:00Z') })])
            db.user.findMany.mockResolvedValue([{ id: 'u9', name: null, username: 'hue', employee: { fullName: 'Nguyễn Thị Huệ' } }])
            const render = jest.fn()
            const error = await service.paperPrint(source, { userId: 'u1' }, render).catch((e: ConflictException) => e)
            expect(error).toBeInstanceOf(ConflictException)
            const body = (error as ConflictException).getResponse() as { code: string; details: { items: Array<Record<string, unknown>> } }
            expect(body.code).toBe('PRINT_REASON_REQUIRED')
            expect(body.details.items[0]).toMatchObject({ documentNo: 'BH001', printCount: 2, lastPrintedBy: 'Nguyễn Thị Huệ' })
            expect(render).not.toHaveBeenCalled()
        })

        it('reprints with a reason as print number 3', async () => {
            db.documentCheckItem.findMany.mockResolvedValue([item({ printCount: 2, printedVersion: 1 })])
            tx.documentCheckItem.update.mockResolvedValue({ printCount: 3, version: 1 })
            tx.documentCheckEvent.create.mockResolvedValue({ seq: 42 })
            await service.paperPrint(source, { userId: 'u1', reason: 'LOST_MAIL' }, async () => PDF)
            expect(tx.documentCheckEvent.create.mock.calls[0][0].data).toMatchObject({ printNo: 3, reason: 'LOST_MAIL' })
        })

        it('only allows an internal copy of a document the customer already signed digitally', async () => {
            db.documentCheckItem.findMany.mockResolvedValue([item({ complete: true, completeChannel: 'DIGITAL' })])
            await expect(service.paperPrint(source, { userId: 'u1', reason: 'LOST_MAIL' }, async () => PDF)).rejects.toThrow('bản lưu nội bộ')
            tx.documentCheckItem.update.mockResolvedValue({ printCount: 1, version: 1 })
            tx.documentCheckEvent.create.mockResolvedValue({ seq: 43 })
            await service.paperPrint(source, { userId: 'u1', reason: 'INTERNAL_COPY' }, async () => PDF)
            // Bản nội bộ không thay "bản đã in để gửi khách".
            expect(tx.documentCheckItem.update.mock.calls[0][0].data.printedVersion).toBeUndefined()
            expect(tx.documentCheckEvent.create.mock.calls[0][0].data).toMatchObject({ internal: true })
        })

        it('requires a note for "other reason"', async () => {
            db.documentCheckItem.findMany.mockResolvedValue([item({ printCount: 1 })])
            await expect(service.checkPaperPrint(source, { userId: 'u1', reason: 'OTHER' })).rejects.toBeInstanceOf(ConflictException)
        })

        it('prints an order that is not tracked (not approved) without recording anything', async () => {
            db.documentCheckItem.findMany.mockResolvedValue([])
            db.salesOrder.findMany.mockResolvedValue([]) // đơn chưa duyệt: không lập bộ nào
            await expect(service.paperPrint(source, { userId: 'u1' }, async () => PDF)).resolves.toEqual(PDF)
            expect(db.$transaction).not.toHaveBeenCalled()
        })
    })

    describe('gửi / nhận / xác nhận', () => {
        it('marks the paper copy received as the version that was printed', async () => {
            db.documentCheckItem.findMany.mockResolvedValueOnce([item({ printCount: 1, printedVersion: 1, version: 2 })]).mockResolvedValue([])
            await service.markReceived({ itemIds: ['item-1'], date: '2026-12-01', userId: 'u1' })
            expect(db.documentCheckItem.update.mock.calls[0][0].data).toMatchObject({ paperReceivedVersion: 1, paperReceivedById: 'u1' })
        })

        it('requires a note when the accountant confirms', async () => {
            await expect(service.confirm({ setIds: ['set-1'], status: 'COMPLETE', note: ' ', userId: 'u1' })).rejects.toThrow('Ghi chú')
            await service.confirm({ setIds: ['set-1'], status: 'COMPLETE', note: 'Khách gửi đủ bản scan', userId: 'u1' })
            expect(db.documentCheckSet.updateMany.mock.calls[0][0].data).toMatchObject({ accountantStatus: 'COMPLETE', accountantById: 'u1' })
        })

        describe('nhận bản giấy theo mã QR', () => {
            const printed = (over: Record<string, unknown> = {}, itemOver: Record<string, unknown> = {}) => ({
                seq: 41,
                printNo: 1,
                version: 1,
                internal: false,
                item: item({ printCount: 1, printedVersion: 1, ...itemOver }),
                set: { month: new Date('2026-11-01T00:00:00Z'), customer: { code: 'KH01' } },
                ...over,
            })
            beforeEach(() => {

                db.documentCheckItem.findMany.mockResolvedValue([])
            })

            it('marks the scanned copy received and reports each code', async () => {
                db.documentCheckEvent.findMany.mockResolvedValue([printed()])
                const { results, summary } = await service.receivePaperScans({ codes: [qrPayload(41), qrPayload(41), 'TPCT:41:deadbeef', 'rác'], date: '2026-12-02', userId: 'u1' })
                expect(results.map((r) => r.result)).toEqual(['RECEIVED', 'DUPLICATE', 'INVALID', 'INVALID'])
                expect(results[0]).toMatchObject({ documentNo: 'BH001', customerCode: 'KH01', month: '2026-11' })
                expect(db.documentCheckItem.update.mock.calls[0][0].data).toMatchObject({ paperReceivedVersion: 1, paperReceivedById: 'u1' })
                expect(summary).toMatchObject({ received: 1, duplicate: 1, invalid: 2 })
            })

            it('flags an old copy, an internal copy and one already received; accepts a typed print number', async () => {
                db.documentCheckEvent.findMany.mockResolvedValue([
                    printed({ seq: 1 }, { id: 'a', version: 2 }),
                    printed({ seq: 2, internal: true }, { id: 'b' }),
                    printed({ seq: 3 }, { id: 'c', paperReceivedVersion: 1, paperReceivedAt: new Date('2026-11-30T00:00:00Z') }),
                ])
                const { results } = await service.receivePaperScans({ codes: [qrPayload(1), qrPayload(2), '#3', '999'], date: '2026-12-02', userId: 'u1' })
                expect(results.map((r) => r.result)).toEqual(['OUTDATED', 'INTERNAL', 'DUPLICATE', 'NOT_FOUND'])
                expect(results[2].message).toContain('30/11/2026')
            })
        })

        it('rejects a malformed date', async () => {
            await expect(service.markMailed({ setIds: ['set-1'], date: '01/12/2026', userId: 'u1' })).rejects.toThrow('YYYY-MM-DD')
        })
    })
})
