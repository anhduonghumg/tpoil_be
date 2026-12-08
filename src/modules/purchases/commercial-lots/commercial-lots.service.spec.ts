import { Prisma } from '@prisma/client'
import { CommercialLotsService } from './commercial-lots.service'

const decimal = (value: number) => new Prisma.Decimal(value)

function setup(outstanding = 1000, draftQty = 0) {
    const invoice = {
        status: 'POSTED', totalAmount: 1000,
        openItem: { status: outstanding > 0 ? 'OPEN' : 'SETTLED', originalAmount: 1000, outstandingAmount: outstanding, entries: [] },
    }
    const order = {
        id: 'order-1', status: 'APPROVED', legalEntityId: 'entity-1', orderNo: 'TM-1', createdById: 'creator',
        lines: [{ orderedQty: 100, unitPrice: 10, taxRate: 0, discountAmount: 0,
            commercialLotPosition: { invoicedQty: 100, withdrawnQty: 0, accountingValue: 1000 } }],
        supplierInvoices: [invoice], termPaymentRequests: [],
    }
    const position = {
        id: 'position-1', invoicedQty: decimal(100), withdrawnQty: decimal(0),
        plannedWarehouseId: 'warehouse-1', plannedWarehouseAreaId: null,
    }
    const tx = {
        purchaseOrder: { findFirst: jest.fn().mockResolvedValue(order) },
        warehouse: { findMany: jest.fn().mockResolvedValue([{ id: 'warehouse-1', areaId: 'area-1', code: 'W1', name: 'Kho 1' }]) },
        commercialLotPosition: { findMany: jest.fn().mockResolvedValue([position]) },
        commercialLotWithdrawalLine: { groupBy: jest.fn().mockResolvedValue(draftQty ? [{ commercialLotPositionId: position.id, _sum: { actualQty: decimal(draftQty) } }] : []) },
        commercialLotWithdrawal: { create: jest.fn().mockResolvedValue({ id: 'withdrawal-1' }) },
    }
    const prisma = {
        purchaseOrder: { findMany: jest.fn().mockResolvedValue([order]) },
        workflowTask: { findMany: jest.fn().mockResolvedValue([]) },
        $transaction: jest.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
        commercialLotWithdrawal: { findUnique: jest.fn().mockResolvedValue({ id: 'withdrawal-1' }) },
    }
    const notify = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = new CommercialLotsService(prisma as any, notify as any, {} as any)
    const dto = { withdrawalNo: 'RUT-1', withdrawalDate: '2026-11-16', lines: [{ commercialLotPositionId: position.id, destinationWarehouseId: 'warehouse-1', actualQty: 100 }] }
    return { service, tx, order, dto, prisma }
}

describe('Mua lô: rút hàng độc lập với thanh toán', () => {
    it.each([1000, 600, 0])('được tạo phiếu khi công nợ còn %s, không cần đề nghị thanh toán', async (outstanding) => {
        const { service, tx, dto } = setup(outstanding)
        await expect(service.createWithdrawal('order-1', dto)).resolves.toEqual({ id: 'withdrawal-1' })
        expect(tx.commercialLotWithdrawal.create).toHaveBeenCalledTimes(1)
        expect(tx.purchaseOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ status: { in: ['APPROVED', 'IN_PROGRESS'] } }),
        }))
    })

    it('vẫn cần hóa đơn đã ghi sổ', async () => {
        const { service, tx, order, dto } = setup()
        order.supplierInvoices = []
        await expect(service.createWithdrawal('order-1', dto)).rejects.toThrow('POSTED_SUPPLIER_INVOICE_REQUIRED')
        expect(tx.commercialLotWithdrawal.create).not.toHaveBeenCalled()
    })

    it('đơn chưa duyệt/đã hủy vẫn bị chặn', async () => {
        const { service, tx, dto } = setup()
        tx.purchaseOrder.findFirst.mockResolvedValue(null)
        await expect(service.createWithdrawal('order-1', dto)).rejects.toThrow('COMMERCIAL_LOT_PURCHASE_NOT_WITHDRAWABLE')
        expect(tx.commercialLotWithdrawal.create).not.toHaveBeenCalled()
    })

    it('không cho rút vượt phần hóa đơn sau khi trừ phiếu đang chờ kho', async () => {
        const { service, tx, dto } = setup(1000, 40)
        dto.lines[0].actualQty = 61
        await expect(service.createWithdrawal('order-1', dto)).rejects.toThrow('Số lượng rút vượt quá lượng hóa đơn còn lại.')
        expect(tx.commercialLotWithdrawal.create).not.toHaveBeenCalled()
        dto.lines[0].actualQty = 60
        await expect(service.createWithdrawal('order-1', dto)).resolves.toEqual({ id: 'withdrawal-1' })
    })

    it('không cho đổi sang kho ngoài kế hoạch', async () => {
        const { service, tx, dto } = setup()
        dto.lines[0].destinationWarehouseId = 'warehouse-2'
        tx.warehouse.findMany.mockResolvedValue([{ id: 'warehouse-2', areaId: 'area-1', code: 'W2', name: 'Kho 2' }])
        await expect(service.createWithdrawal('order-1', dto)).rejects.toThrow('Kho rút phải đúng kho nhận đích danh đã chọn trên đơn mua.')
        expect(tx.commercialLotWithdrawal.create).not.toHaveBeenCalled()
    })

    it('có hàng rút khi chưa trả hoặc trả một phần vẫn hiện Sẵn sàng rút', () => {
        for (const outstanding of [1000, 600, 0]) {
            const { service, order } = setup(outstanding)
            expect(service['lifecycle'](order)).toBe('READY_TO_WITHDRAW')
        }
    })

    it('rút xong nhưng còn nợ: vẫn Chờ thanh toán, trả đủ mới Hoàn tất', () => {
        for (const outstanding of [1000, 600, 0]) {
            const { service, order } = setup(outstanding)
            order.lines[0].commercialLotPosition.withdrawnQty = 100
            expect(service['lifecycle'](order)).toBe(outstanding > 0 ? 'PENDING_PAYMENT' : 'COMPLETED')
        }
    })
})

describe('Danh sách mua lô: theo dõi hàng và công nợ riêng', () => {
    it.each([1000, 600])('công nợ còn %s: cùng đơn xuất hiện cả Chờ thanh toán và Rút lô', async (outstanding) => {
        const { service } = setup(outstanding)
        for (const lifecycle of ['PENDING_PAYMENT', 'WITHDRAW']) {
            const result = await service.list({ lifecycle })
            expect(result.total).toBe(1)
            expect(result.items[0].lifecycle).toBe('READY_TO_WITHDRAW')
            expect(result.counts.PENDING_PAYMENT).toBe(1)
            expect(result.counts.WITHDRAW).toBe(1)
        }
    })

    it('trả đủ: ra khỏi nhóm nợ, vẫn có trong nhóm Rút lô', async () => {
        const { service } = setup(0)
        expect((await service.list({ lifecycle: 'PENDING_PAYMENT' })).total).toBe(0)
        expect((await service.list({ lifecycle: 'WITHDRAW' })).total).toBe(1)
    })

    it('hết hàng nhưng còn nợ: vẫn Chờ thanh toán, không còn trong nhóm Rút lô', async () => {
        const { service, order } = setup(600)
        order.status = 'COMPLETED'
        order.lines[0].commercialLotPosition.withdrawnQty = 100
        expect((await service.list({ lifecycle: 'PENDING_PAYMENT' })).total).toBe(1)
        expect((await service.list({ lifecycle: 'WITHDRAW' })).total).toBe(0)
    })

    it.each(['DRAFT', 'CANCELLED'])('%s không xuất hiện trong nhóm chờ thanh toán hoặc rút lô', async (status) => {
        const { service, order } = setup()
        order.status = status
        expect((await service.list({ lifecycle: 'PENDING_PAYMENT' })).total).toBe(0)
        expect((await service.list({ lifecycle: 'WITHDRAW' })).total).toBe(0)
    })
})
