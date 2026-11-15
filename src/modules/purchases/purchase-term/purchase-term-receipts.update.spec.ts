import { GoodsReceiptStatus, Prisma } from '@prisma/client'
import { PurchaseTermReceiptsService } from './purchase-term-receipts.service'

const D = (value: number) => new Prisma.Decimal(value)
const buyer = { userId: 'buyer' }
const keeper = { userId: 'keeper', permissions: ['operations.warehouse.manage'] }
const change = { tankQty: 2_001_000, adjustmentReason: 'Sửa theo biên bản đo bồn', relatedUpdatesConfirmed: true }

function setup(options: { method?: string; stockPosted?: boolean; status?: GoodsReceiptStatus } = {}) {
    const current: any = {
        id: 'receipt', version: 1, receiptNo: 'GRTERM202611-0002', status: options.status ?? GoodsReceiptStatus.CONFIRMED,
        stockPostedAt: options.stockPosted === false ? null : new Date('2026-11-11'), purchaseOrderId: 'order',
        productId: 'product', supplierLocationId: 'warehouse', receiptDate: new Date('2026-10-09'),
        qty: D(2_002_303), standardQtyV15: D(2_000_000), tankQty: D(2_002_303), billQty: D(2_023_195),
        temporaryWithdrawQty: D(2_000_000), billToTankLossQty: D(20_892),
        purchaseOrderLine: { productId: 'product', receivingWarehouseId: 'warehouse', orderedQty: D(2_000_000) },
        purchaseOrder: { orderNo: 'TE01' }, warehouse: { name: 'Kho 01' }, lines: [{ id: 'receipt-line' }],
    }
    const requests: any[] = []
    const delegate = {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn(async () => requests.filter((r) => r.status === 'PENDING')),
        updateMany: jest.fn(async () => { requests.filter((r) => r.status === 'PENDING').forEach((r) => { r.status = 'SUPERSEDED' }); return { count: 1 } }),
        create: jest.fn(async ({ data }: any) => { const r = { id: `request-${requests.length + 1}`, status: 'PENDING', ...data }; requests.push(r); return r }),
        findUniqueOrThrow: jest.fn(async ({ where }: any) => requests.find((r) => r.id === where.id)),
        findUnique: jest.fn(async ({ where }: any) => { const r = requests.find((r) => r.id === where.id); return r ? { ...r, receipt: { warehouseId: 'warehouse' } } : null }),
        update: jest.fn(async ({ where, data }: any) => { const r = requests.find((r) => r.id === where.id); Object.assign(r, data); return r }),
    }
    const tx = {
        $executeRaw: jest.fn().mockResolvedValue(1),
        warehouse: { findUnique: jest.fn().mockResolvedValue({ legalEntity: { partyId: 'owner' } }) },
        goodsReceipt: { update: jest.fn(async ({ data }: any) => { current.version += data.version?.increment ?? 0; return current }) },
        goodsReceiptLine: { update: jest.fn(async ({ data }: any) => {
            for (const [key, value] of Object.entries(data)) if (value !== undefined) current[key === 'actualQty' ? 'qty' : key] = value
            return current
        }) },
        receiptAdjustmentRequest: delegate,
    }
    const prisma = {
        termPurchaseProfile: { findUnique: jest.fn().mockResolvedValue({ pricingMethod: options.method ?? 'STANDARD' }) },
        receiptAdjustmentRequest: delegate,
        $transaction: jest.fn(async (fn) => fn(tx)),
    }
    const pricing = { refreshBossSheetPlatts: jest.fn().mockResolvedValue(null), refreshStandardReceiptPricing: jest.fn().mockResolvedValue(undefined) }
    const haiLinh = { refreshReceiptDependencies: jest.fn().mockResolvedValue(undefined) }
    const posting = { correctReceiptActualQty: jest.fn(async (_tx, args) => { current.qty = D(args.actualQty) }) }
    const notifications = { emit: jest.fn().mockResolvedValue({}), resolveWorkItems: jest.fn().mockResolvedValue({}) }
    const scope = { usersForWarehouse: jest.fn().mockResolvedValue(['keeper']), assertCanAct: jest.fn(), allowedWarehouseIds: jest.fn().mockReturnValue(null) }
    const service = new PurchaseTermReceiptsService(prisma as any, {} as any, posting as any, notifications as any, pricing as any, {} as any, haiLinh as any, scope as any)
    jest.spyOn(service, 'findById').mockResolvedValue(current)
    return { service, tx, prisma, pricing, haiLinh, posting, notifications, scope, current, requests }
}

describe('TERM corrections: purchasing continues, warehouse approves stock', () => {
    it('updates purchasing measurements and prices but leaves posted stock unchanged and notifies warehouse', async () => {
        const { service, current, requests, posting, pricing, notifications } = setup()
        await service.update('receipt', change, buyer)
        expect(String(current.tankQty)).toBe('2001000')
        expect(String(current.billToTankLossQty)).toBe('22195')
        expect(String(current.qty)).toBe('2002303')
        expect(posting.correctReceiptActualQty).not.toHaveBeenCalled()
        expect(pricing.refreshStandardReceiptPricing).toHaveBeenCalled()
        expect(requests[0]).toMatchObject({ status: 'PENDING', reason: change.adjustmentReason, requestedById: 'buyer', proposedSnapshot: { stockActualQty: 2_001_000 }, beforeSnapshot: { qty: 2_002_303 } })
        expect(notifications.emit).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ recipientUserIds: ['keeper'], actionRequired: true }) }), expect.anything())
    })

    it('requires a reason and an authenticated requester', async () => {
        const { service } = setup()
        await expect(service.update('receipt', { ...change, adjustmentReason: undefined }, buyer)).rejects.toThrow('Nhập lý do')
        await expect(service.update('receipt', change)).rejects.toThrow('RECEIPT_ADJUSTMENT_REQUESTER_REQUIRED')
    })

    it('requires the save warning acknowledgment', async () => {
        const { service, tx } = setup()
        await expect(service.update('receipt', { ...change, relatedUpdatesConfirmed: false }, buyer)).rejects.toThrow('Vui lòng xác nhận cảnh báo')
        expect(tx.goodsReceipt.update).not.toHaveBeenCalled()
    })

    it('keeps notes editable without creating or replacing a pending stock request', async () => {
        const { service, requests, notifications } = setup()
        await service.update('receipt', change, buyer)
        notifications.emit.mockClear()
        await service.update('receipt', { note: 'Tiếp tục hoàn thiện hồ sơ' }, buyer)
        expect(requests).toHaveLength(1)
        expect(requests[0].status).toBe('PENDING')
        expect(notifications.emit).not.toHaveBeenCalled()
    })

    it('supersedes an old pending request when purchasing revises measurements again', async () => {
        const { service, requests, notifications } = setup()
        await service.update('receipt', change, buyer)
        await service.update('receipt', { ...change, tankQty: 2_000_000 }, buyer)
        expect(requests.map((r) => r.status)).toEqual(['SUPERSEDED', 'PENDING'])
        expect(notifications.resolveWorkItems).toHaveBeenCalled()
    })

    it('changes posted stock only after scoped warehouse approval', async () => {
        const { service, current, posting, requests } = setup()
        await service.update('receipt', change, buyer)
        await service.reviewAdjustment(requests[0].id, { decision: 'APPROVE' }, keeper)
        expect(String(current.qty)).toBe('2001000')
        expect(posting.correctReceiptActualQty).toHaveBeenCalledTimes(1)
        expect(requests[0].status).toBe('APPROVED')
        await expect(service.reviewAdjustment(requests[0].id, { decision: 'APPROVE' }, keeper)).rejects.toThrow('Yêu cầu đã được xử lý')
        expect(posting.correctReceiptActualQty).toHaveBeenCalledTimes(1)
    })

    it('rejects without undoing purchasing work or changing warehouse stock', async () => {
        const { service, current, posting, requests } = setup()
        await service.update('receipt', change, buyer)
        await service.reviewAdjustment(requests[0].id, { decision: 'REJECT', note: 'Cần kiểm tra lại phép đo' }, keeper)
        expect(String(current.qty)).toBe('2002303')
        expect(String(current.tankQty)).toBe('2001000')
        expect(requests[0].status).toBe('REJECTED')
        expect(posting.correctReceiptActualQty).not.toHaveBeenCalled()
    })

    it('requires rejection notes and warehouse permissions', async () => {
        const { service } = setup()
        await expect(service.reviewAdjustment('request', { decision: 'APPROVE' }, buyer)).rejects.toThrow('WAREHOUSE_APPROVAL_PERMISSION_REQUIRED')
        await expect(service.reviewAdjustment('request', { decision: 'REJECT' }, keeper)).rejects.toThrow('Nhập lý do từ chối')
    })

    it('enforces warehouse scope before reviewing', async () => {
        const { service, scope, requests, posting } = setup()
        await service.update('receipt', change, buyer)
        scope.assertCanAct.mockImplementation(() => { throw new Error('OUT_OF_SCOPE') })
        await expect(service.reviewAdjustment(requests[0].id, { decision: 'APPROVE' }, keeper)).rejects.toThrow('OUT_OF_SCOPE')
        expect(posting.correctReceiptActualQty).not.toHaveBeenCalled()
    })

    it('filters the warehouse queue to the actor warehouse scope before pagination', async () => {
        const { service, scope, prisma } = setup()
        scope.allowedWarehouseIds.mockReturnValue(['allowed-warehouse'])
        await service.listWarehouseAdjustments(keeper, 2, 20)
        expect(prisma.receiptAdjustmentRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
            skip: 20, take: 20, where: expect.objectContaining({ receipt: expect.objectContaining({ warehouseId: { in: ['allowed-warehouse'] } }) }),
        }))
    })

    it('does not approve stale quantities', async () => {
        const { service, current, requests, posting } = setup()
        await service.update('receipt', change, buyer)
        current.tankQty = D(1_999_999)
        await expect(service.reviewAdjustment(requests[0].id, { decision: 'APPROVE' }, keeper)).rejects.toThrow('Số liệu đã thay đổi')
        expect(posting.correctReceiptActualQty).not.toHaveBeenCalled()
    })

    it('keeps Hai Linh purchased stock independent of tank measurements', async () => {
        const { service, requests, posting } = setup({ method: 'HAI_LINH' })
        await service.update('receipt', change, buyer)
        expect(requests[0].proposedSnapshot.stockActualQty).toBe(2_002_303)
        await service.reviewAdjustment(requests[0].id, { decision: 'APPROVE' }, keeper)
        expect(posting.correctReceiptActualQty).not.toHaveBeenCalled()
    })

    it('keeps the original edit behavior before warehouse posting', async () => {
        const { service, current, requests } = setup({ stockPosted: false, method: 'HAI_LINH' })
        await service.update('receipt', { tankQty: 2_001_000, temporaryWithdrawQty: 1_999_000, relatedUpdatesConfirmed: true }, buyer)
        expect(String(current.qty)).toBe('1999000')
        expect(requests).toHaveLength(0)
    })

    it('rejects edits to voided receipts', async () => {
        const { service } = setup({ status: GoodsReceiptStatus.VOID })
        await expect(service.update('receipt', change, buyer)).rejects.toThrow('TERM_GOODS_RECEIPT_ALREADY_VOID')
    })

    it('resubmits the current purchasing measurements without forcing another edit', async () => {
        const { service, requests, current } = setup()
        await service.update('receipt', change, buyer)
        await service.reviewAdjustment(requests[0].id, { decision: 'REJECT', note: 'Bổ sung biên bản' }, keeper)
        await service.resubmitAdjustment('receipt', 'Đã bổ sung biên bản', buyer)
        expect(requests.map((r) => r.status)).toEqual(['REJECTED', 'PENDING'])
        expect(String(current.qty)).toBe('2002303')
    })
})
