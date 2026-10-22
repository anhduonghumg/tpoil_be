import { ConflictException } from '@nestjs/common'
import { SalesDeliveryStatus, SalesInvoiceStatus, SalesOrderKind } from '@prisma/client'
import { SalesDeliveriesService } from './sales-deliveries.service'

/**
 * Hủy lệnh xuất đã ghi nhận: không được để lại hóa đơn nháp dựng từ lượng của lệnh cũ, và
 * không được hủy khi hóa đơn đang gửi/đã gửi MISA (kể cả lần gửi lỗi).
 */

function makeService(options: {
    invoiceStatus?: SalesInvoiceStatus | null
    withdrawalRequestId?: string | null
    hasReturn?: boolean
}) {
    const calls: string[] = []
    const withdrawals = { onDeliveryVoided: jest.fn().mockResolvedValue('WAREHOUSE_PROCESSING') }
    const reservations = { reserveOrder: jest.fn() }
    const tx: any = {
        salesDelivery: {
            findUnique: jest.fn().mockResolvedValue({
                id: 'd1',
                deliveryNo: 'XK1',
                status: SalesDeliveryStatus.POSTED,
                version: 1,
                warehouseId: 'w1',
                salesOrderId: 'so1',
                withdrawalRequestId: options.withdrawalRequestId ?? null,
                plannedAt: new Date(),
                salesOrder: { id: 'so1', kind: SalesOrderKind.SINGLE, orderDate: new Date() },
                lines: [],
            }),
            update: jest.fn().mockResolvedValue({}),
            create: jest.fn().mockResolvedValue({ id: 'd2' }),
            findUniqueOrThrow: jest.fn().mockResolvedValue({ salesOrderId: 'so1' }),
        },
        documentSequence: { upsert: jest.fn().mockResolvedValue({ currentNo: 7 }) },
        salesReturn: { findFirst: jest.fn().mockResolvedValue(options.hasReturn ? { returnNo: 'NT1', status: 'POSTED' } : null) },
        salesInvoice: {
            findFirst: jest.fn().mockImplementation(({ where }) => {
                const status = options.invoiceStatus
                if (!status || !where.status.in.includes(status)) return Promise.resolve(null)
                return Promise.resolve({ id: 'inv1', invoiceNoInternal: 'HD1', misaInvoiceNo: null, status })
            }),
            updateMany: jest.fn().mockImplementation(() => {
                calls.push('cancelDrafts')
                return Promise.resolve({ count: 1 })
            }),
        },
        salesOrderLine: { updateMany: jest.fn() },
    }
    const prisma: any = { $transaction: (fn: any) => fn(tx) }
    const service = new SalesDeliveriesService(
        prisma,
        { record: jest.fn() } as any, // events
        { recompute: jest.fn() } as any, // status
        { assertCanAct: jest.fn() } as any, // scope
        {
            reverse: jest.fn().mockImplementation(() => {
                calls.push('reverseStock')
                return Promise.resolve()
            }),
        } as any, // issuePosting
        reservations as any,
        {} as any, // reconciliation
        { applyIssued: jest.fn() } as any, // lots
        withdrawals as any,
        {} as any, // notificationOutbox
        {} as any, // invoices
    )
    return { service, tx, calls, withdrawals, reservations }
}

const actor = { userId: 'u1', permissions: [], scopes: [] } as any

describe('SalesDeliveriesService.voidPosted — hóa đơn', () => {
    it.each([SalesInvoiceStatus.ISSUED, SalesInvoiceStatus.PENDING_ISSUE, SalesInvoiceStatus.ISSUE_FAILED])(
        'chặn khi hóa đơn đang ở %s',
        async (invoiceStatus) => {
            const { service } = makeService({ invoiceStatus })
            await expect(service.voidPosted('d1', { reason: 'Sai lượng' } as any, actor)).rejects.toBeInstanceOf(
                ConflictException,
            )
        },
    )

    it('lệnh đã có phiếu nhập trả thì không hủy được (tránh trả giá vốn/tồn hai lần)', async () => {
        const { service, calls } = makeService({ hasReturn: true })
        await expect(service.voidPosted('d1', { reason: 'Sai lượng' } as any, actor)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'SALES_DELIVERY_HAS_RETURN' }),
        })
        expect(calls).toEqual([])
    })

    it('hủy hóa đơn nháp của đơn trước khi đảo xuất kho', async () => {
        const { service, tx, calls } = makeService({ invoiceStatus: SalesInvoiceStatus.DRAFT })
        await service.voidPosted('d1', { reason: 'Sai lượng' } as any, actor)
        expect(calls).toEqual(['cancelDrafts', 'reverseStock'])
        expect(tx.salesInvoice.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { status: SalesInvoiceStatus.DRAFT, salesOrderId: 'so1' },
                data: expect.objectContaining({ status: SalesInvoiceStatus.CANCELLED }),
            }),
        )
    })

    it('lệnh xuất của phiếu rút chỉ hủy hóa đơn nháp của đúng phiếu rút đó', async () => {
        const { service, tx } = makeService({ invoiceStatus: null, withdrawalRequestId: 'wr1' })
        await service.voidPosted('d1', { reason: 'Sai lượng' } as any, actor)
        expect(tx.salesInvoice.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { status: SalesInvoiceStatus.DRAFT, withdrawalRequestId: 'wr1' } }),
        )
    })
})

describe('SalesDeliveriesService.voidPosted — lệnh xuất của phiếu rút', () => {
    it('lệnh bổ sung vẫn gắn phiếu rút, và phiếu rút tự giữ hàng (không giữ theo đơn)', async () => {
        const { service, tx, withdrawals, reservations } = makeService({ withdrawalRequestId: 'wr1' })
        const result = await service.voidPosted('d1', { reason: 'Sai lượng', createRevision: true } as any, actor)
        expect(result.revisionId).toBe('d2')
        expect(tx.salesDelivery.create).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ withdrawalRequestId: 'wr1' }) }),
        )
        expect(withdrawals.onDeliveryVoided).toHaveBeenCalledWith(tx, 'wr1', 'd2', actor)
        expect(reservations.reserveOrder).not.toHaveBeenCalled()
    })

    it('không lệnh bổ sung: vẫn đồng bộ trạng thái phiếu rút', async () => {
        const { service, tx, withdrawals } = makeService({ withdrawalRequestId: 'wr1' })
        await service.voidPosted('d1', { reason: 'Sai lượng' } as any, actor)
        expect(withdrawals.onDeliveryVoided).toHaveBeenCalledWith(tx, 'wr1', null, actor)
    })

    it('đơn lấy 1 lần: lệnh bổ sung giữ hàng theo đơn như cũ', async () => {
        const { service, withdrawals, reservations } = makeService({})
        await service.voidPosted('d1', { reason: 'Sai lượng', createRevision: true } as any, actor)
        expect(withdrawals.onDeliveryVoided).not.toHaveBeenCalled()
        expect(reservations.reserveOrder).toHaveBeenCalled()
    })
})
