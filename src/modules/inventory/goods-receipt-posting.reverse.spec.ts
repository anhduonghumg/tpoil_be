import { ExpectedSupplyStatus, Prisma } from '@prisma/client'
import { GoodsReceiptPostingService } from './goods-receipt-posting.service'

/**
 * Đảo phiếu nhập phải mở lại phần tồn dự kiến mà phiếu đó đã đáp ứng. Trước đây nguồn dự
 * kiến vẫn báo "đã về" cho lượng hàng không còn trong kho.
 */

const D = (value: number) => new Prisma.Decimal(value)

function makeService(supplies: Record<string, { fulfilled: number; status: ExpectedSupplyStatus }>) {
    const state: Record<string, { id: string; fulfilledActualQty: Prisma.Decimal; status: ExpectedSupplyStatus }> = {}
    for (const [id, supply] of Object.entries(supplies)) {
        state[id] = { id, fulfilledActualQty: D(supply.fulfilled), status: supply.status }
    }
    const tx: any = {
        expectedSupplyAllocation: {
            findMany: jest.fn(),
            delete: jest.fn(),
        },
        expectedSupply: {
            findUniqueOrThrow: jest.fn().mockImplementation(({ where }) => Promise.resolve({ ...state[where.id] })),
            update: jest.fn().mockImplementation(({ where, data }) => {
                state[where.id].fulfilledActualQty = data.fulfilledActualQty
                state[where.id].status = data.status
                return Promise.resolve(state[where.id])
            }),
        },
        inventoryPosting: { findUnique: jest.fn().mockResolvedValue({ id: 'posting', postingNo: 'GR-1' }) },
        inventoryPendingRelease: { findMany: jest.fn().mockResolvedValue([]) },
        inventoryLedgerEntry: {
            findMany: jest.fn().mockResolvedValue([{ warehouseId: 'W', ownerPartyId: 'O', inventoryLotId: 'L' }]),
        },
        // Không có đơn nào đang giữ trên lô của phiếu.
        inventoryReservationLine: { findMany: jest.fn().mockResolvedValue([]) },
    }
    const inventory = { reverse: jest.fn().mockResolvedValue({ id: 'reversal' }), changeRestriction: jest.fn() }
    const service = new GoodsReceiptPostingService(inventory as any)
    const reverse = () =>
        service.reverseReceipt(tx, { goodsReceiptId: 'gr-1', effectiveAt: new Date('2026-10-13T00:00:00Z') })
    return { reverse, tx, state, inventory }
}

describe('GoodsReceiptPostingService.reverseReceipt — tồn dự kiến', () => {
    it('mở lại nguồn dự kiến đã được phiếu nhập đáp ứng và xóa phân bổ', async () => {
        const { reverse, tx, state, inventory } = makeService({
            'exp-full': { fulfilled: 100, status: ExpectedSupplyStatus.FULFILLED },
            'exp-part': { fulfilled: 80, status: ExpectedSupplyStatus.PARTIALLY_FULFILLED },
        })
        tx.expectedSupplyAllocation.findMany.mockResolvedValue([
            { id: 'alloc-1', expectedSupplyId: 'exp-full', actualQty: D(100) },
            { id: 'alloc-2', expectedSupplyId: 'exp-part', actualQty: D(30) },
        ])

        await reverse()

        expect(state['exp-full']).toMatchObject({ status: ExpectedSupplyStatus.OPEN })
        expect(state['exp-full'].fulfilledActualQty.toNumber()).toBe(0)
        expect(state['exp-part']).toMatchObject({ status: ExpectedSupplyStatus.PARTIALLY_FULFILLED })
        expect(state['exp-part'].fulfilledActualQty.toNumber()).toBe(50)
        expect(tx.expectedSupplyAllocation.delete).toHaveBeenCalledTimes(2)
        expect(inventory.reverse).toHaveBeenCalledTimes(1)
    })

    it('nguồn dự kiến đã hủy thì giữ nguyên trạng thái hủy', async () => {
        const { reverse, tx, state } = makeService({
            'exp-cancelled': { fulfilled: 40, status: ExpectedSupplyStatus.CANCELLED },
        })
        tx.expectedSupplyAllocation.findMany.mockResolvedValue([
            { id: 'alloc-1', expectedSupplyId: 'exp-cancelled', actualQty: D(40) },
        ])

        await reverse()

        expect(state['exp-cancelled'].status).toBe(ExpectedSupplyStatus.CANCELLED)
        expect(state['exp-cancelled'].fulfilledActualQty.toNumber()).toBe(0)
    })
})
