import { Prisma, SalesInvoiceDocumentType, SalesInvoiceStatus } from '@prisma/client'
import { SalesInvoicesService } from './sales-invoices.service'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { invoiceSourceFingerprint } from './invoice-accounting-edits'
import { SalesWarehouseScopeService } from './sales-warehouse-scope.service'

describe('Invoice accounting change review is independent from issuance', () => {
    function setup() {
        const tx: any = { $queryRaw: jest.fn().mockResolvedValue([]), salesWorkflowEvent: { create: jest.fn().mockResolvedValue({ id: 'decision' }) }, salesInvoice: { update: jest.fn() } }
        const outbox = { emit: jest.fn().mockResolvedValue({}) }
        const prisma: any = { $transaction: jest.fn(fn => fn(tx)) }
        const service: any = new SalesInvoicesService(prisma, {} as any, {} as any, {} as any, outbox as any, {} as any, { postSalesInvoice: jest.fn().mockResolvedValue(null) } as any)
        jest.spyOn(service, 'accountingChangeAudience').mockResolvedValue({ invoice: { status: 'ISSUED', invoiceNoInternal: 'HD01', createdById: 'accountant' }, owners: ['sale'], warehouseUsers: ['warehouse'], userIds: ['sale', 'warehouse'] })
        jest.spyOn(service, 'accountingChangeHistory').mockResolvedValue({ id: 'change', decisionId: null, status: 'PENDING' })
        jest.spyOn(service, 'accountingChange').mockResolvedValue({})
        return { service, tx, outbox, prisma }
    }
    it('allows sale to confirm after issuance, without touching invoice/stock status', async () => {
        const { service, tx, outbox } = setup()
        await service.reviewAccountingChange('invoice', { changeId: 'change', decision: 'CONFIRMED' }, { userId: 'sale', permissions: [PERMISSIONS.sales.view] })
        expect(tx.salesWorkflowEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: 'ACCOUNTING_CONFIRMED', actorId: 'sale' }) }))
        expect(tx.salesInvoice.update).not.toHaveBeenCalled()
        // Kết quả xác nhận chỉ báo kế toán đã sửa hóa đơn, không báo lại chính người bấm.
        expect(outbox.emit).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'sales.invoice.accounting_reviewed', payload: expect.objectContaining({ recipientUserIds: ['accountant'], excludeUserIds: ['sale'] }) }), tx)
    })
    it('allows manager rejection after sale confirmation without cancelling an issued invoice', async () => {
        const { service, tx } = setup()
        service.accountingChangeHistory.mockResolvedValue({ id: 'change', decisionId: 'sale-decision', status: 'CONFIRMED' })
        await service.reviewAccountingChange('invoice', { changeId: 'change', previousDecisionId: 'sale-decision', decision: 'REJECTED', reason: 'Chưa khớp phiếu kho' }, { userId: 'manager', permissions: [PERMISSIONS.sales.approveOrder] })
        expect(tx.salesWorkflowEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: 'ACCOUNTING_REJECTED', reason: 'Chưa khớp phiếu kho' }) }))
        expect(tx.salesInvoice.update).not.toHaveBeenCalled()
    })
    it('denies unrelated sales, warehouse confirmation and sale rejection', async () => {
        for (const [user, decision] of [['other', 'CONFIRMED'], ['warehouse', 'CONFIRMED'], ['sale', 'REJECTED']] as const) {
            const { service, tx } = setup()
            await expect(service.reviewAccountingChange('invoice', { changeId: 'change', decision, reason: 'reason' }, { userId: user, permissions: [PERMISSIONS.sales.view] })).rejects.toThrow('không có quyền')
            expect(tx.salesWorkflowEvent.create).not.toHaveBeenCalled()
        }
    })
    it('requires manager rejection reason and checks stale decisions inside the transaction lock', async () => {
        const { service, tx } = setup()
        const actor = { userId: 'manager', permissions: [PERMISSIONS.sales.approveOrder] }
        await expect(service.reviewAccountingChange('invoice', { changeId: 'change', decision: 'REJECTED', reason: ' ' }, actor)).rejects.toThrow('lý do')
        await expect(service.reviewAccountingChange('invoice', { changeId: 'change', previousDecisionId: 'old', decision: 'CONFIRMED' }, actor)).rejects.toThrow('đã thay đổi')
        expect(tx.$queryRaw).toHaveBeenCalled()
        expect(tx.salesWorkflowEvent.create).not.toHaveBeenCalled()
    })
    it('recovers the same draft after a lost create response without rebuilding changed/completed source data', async () => {
        const { service, tx } = setup()
        tx.salesInvoice.findFirst = jest.fn().mockResolvedValue({ id: 'existing' })
        tx.salesWorkflowEvent.findFirst = jest.fn().mockResolvedValue({ metadata: { requestId: 'request-1' } })
        jest.spyOn(service, 'buildDraft').mockRejectedValue(new Error('source may already be completed'))
        jest.spyOn(service, 'detail').mockResolvedValue({ id: 'existing' })
        expect(await service.createDraft({ salesOrderId: 'source', requestId: 'request-1', expectedFingerprint: 'stale' }, { userId: 'accountant' })).toEqual({ id: 'existing' })
        expect(service.buildDraft).not.toHaveBeenCalled()
        await expect(service.createDraft({ salesOrderId: 'source', requestId: 'different' }, { userId: 'accountant' })).rejects.toThrow('đã có hóa đơn')
    })
    it.each([
        ['SUCCESS', null, false, false],
        ['STARTED', null, false, false],
        ['FAILED', 'HasReplacementInvoice', false, false],
        ['FAILED', 'AdjustReplaceReasonCode', true, false],
        ['SUCCESS', null, false, true],
    ] as const)('retry %s %s processing=%s issued=%s never publishes again', async (status, errorCode, processing, published) => {
        const { service, prisma } = setup()
        const provider = { misaEnvironment: 'TEST', misaMock: false, misaProviderKey: 'provider' }
        service.misa = { publicationContext: jest.fn().mockResolvedValue(provider), maskPayload: (v: unknown) => v, getStatus: jest.fn().mockResolvedValue({processing, published}), publish: jest.fn() }
        prisma.salesInvoice = { findUnique: jest.fn().mockResolvedValue({ ...provider, id: 'invoice', version: 2, status: 'ISSUE_FAILED', documentType: 'ORIGINAL', invoiceNoInternal: 'HD01' }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) }
        prisma.salesInvoiceIssuance = { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([{status, errorCode, httpStatus: 200}]), create: jest.fn().mockResolvedValue({id:'log'}), update: jest.fn() }
        jest.spyOn(service, 'confirmDayTradePurchaseInvoice').mockResolvedValue(undefined)
        jest.spyOn(service, 'markFailed').mockResolvedValue(undefined)
        jest.spyOn(service, 'recordIssued').mockResolvedValue('recovered')
        const result = service.issue('invoice', {userId:'accountant'})
        if (published) await expect(result).resolves.toBe('recovered')
        else await expect(result).rejects.toMatchObject({ response: { code: processing ? 'MISA_STILL_PROCESSING' : 'MISA_VERIFY_PREVIOUS' } })
        expect(service.misa.getStatus).toHaveBeenCalledWith('HD01', 'provider')
        expect(service.misa.publish).not.toHaveBeenCalled()
    })
    it('claims issuance atomically to stop concurrent publish requests; review status is never a gate', async () => {
        const { service, prisma } = setup()
        prisma.salesInvoice = { findUnique: jest.fn().mockResolvedValue({ id: 'invoice', version: 1, status: SalesInvoiceStatus.DRAFT, documentType: SalesInvoiceDocumentType.ORIGINAL, invoiceNoInternal: 'HD01' }), updateMany: jest.fn().mockResolvedValue({ count: 0 }) }
        service.misa.publicationContext = jest.fn().mockResolvedValue({ misaEnvironment: 'TEST', misaMock: false, misaProviderKey: 'test' })
        prisma.salesInvoiceIssuance = { count: jest.fn().mockResolvedValue(0) }
        jest.spyOn(service, 'confirmDayTradePurchaseInvoice').mockResolvedValue(undefined)
        await expect(service.issue('invoice', { userId: 'accountant' })).rejects.toThrow('đang được phát hành')
        expect(prisma.salesInvoice.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ version: 1 }) }))
        expect(service.accountingChangeHistory).not.toHaveBeenCalled()
    })
    it('persists the edited draft, before/after history and warehouse/sale notification in one transaction without approval', async () => {
        const { service, tx, outbox } = setup()
        const d = (value: number) => new Prisma.Decimal(value)
        const original = { order: { customer: { name: 'KH' }, customerPartyId: 'customer', currency: 'VND', paymentPlans: [], paymentTermDays: 0 },
            lines: [{ salesOrderLineId: 'line', salesDeliveryLineId: null, productId: 'product', description: 'DO', uom: 'LITER', qty: d(10), unitPrice: d(20000), discountAmount: d(1000), netAmount: d(199000), taxAmount: d(0), taxRate: null, lineTotal: d(199000) }],
            totals: { subtotal: d(200000), discountTotal: d(1000), taxTotal: d(0), grandTotal: d(199000) } }
        tx.salesInvoice.findFirst = jest.fn().mockResolvedValue(null)
        tx.salesInvoice.create = jest.fn().mockResolvedValue({ id: 'invoice', invoiceNoInternal: 'HD01' })
        tx.salesWorkflowEvent.create.mockResolvedValue({ id: 'change' })
        service.events = { record: jest.fn().mockResolvedValue({}) }
        jest.spyOn(service, 'nextInvoiceNo').mockResolvedValue('HD01')
        jest.spyOn(service, 'buildDraft').mockResolvedValue(original)
        jest.spyOn(service, 'detail').mockResolvedValue({ id: 'invoice' })
        const fingerprint = invoiceSourceFingerprint(original)
        await service.createDraft({ salesOrderId: 'order', expectedFingerprint: fingerprint, requestId: 'request', changeReason: 'Khách đổi lượng', lineEdits: [{ salesOrderLineId: 'line', qty: '5', discountUnitPrice: '200' }] }, { userId: 'accountant' })
        expect(tx.salesInvoice.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
            grandTotal: d(99000), lines: { create: [expect.objectContaining({ qty: d(5), discountAmount: d(1000), lineTotal: d(99000) })] },
        }) }))
        expect(tx.salesWorkflowEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: 'ACCOUNTING_EDITED', reason: 'Khách đổi lượng', metadata: expect.objectContaining({ before: [expect.objectContaining({ qty: '10' })], after: [expect.objectContaining({ qty: '5', discountUnitPrice: '200' })] }) }) }))
        expect(outbox.emit).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'sales.invoice.accounting_changed', payload: expect.objectContaining({ recipientUserIds: ['sale', 'warehouse'] }) }), tx)
        expect(original.lines[0].qty.toString()).toBe('10')
    })
    it('routes confirmation to the assigned salesperson and not the accountant who entered the order', async () => {
        const warehouseUsers = jest.spyOn(SalesWarehouseScopeService.prototype, 'usersForWarehouse').mockResolvedValue(['warehouse-user'])
        try {
            const service: any = new SalesInvoicesService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any)
            const tx = { salesInvoice: { findUniqueOrThrow: jest.fn().mockResolvedValue({
                salesOrder: { createdById: 'accountant', submittedById: 'accountant', salesOwner: { userId: 'assigned-sale' }, lines: [{ issueWarehouseId: 'planned-warehouse' }] },
                withdrawalRequest: null, lines: [{ deliveryLine: { delivery: { warehouseId: 'actual-warehouse' } } }],
            }) } }
            const result = await service.accountingChangeAudience(tx, 'invoice')
            expect(result.owners).toEqual(['assigned-sale'])
            expect(result.userIds).toEqual(['assigned-sale', 'warehouse-user'])
            expect(warehouseUsers).toHaveBeenCalledWith('actual-warehouse', expect.any(Array))
        } finally { warehouseUsers.mockRestore() }
    })
})
