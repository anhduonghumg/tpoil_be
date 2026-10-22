import { GoodsReceiptStatus, Prisma } from '@prisma/client'
import { WarehouseOperationsService } from './warehouse-operations.service'

/**
 * Phân bổ tồn dự kiến thủ công: chỉ nhận phiếu nhập đã xác nhận, và một dòng nhận chỉ đáp
 * ứng được tổng cộng đúng lượng đã nhận trên mọi nguồn dự kiến.
 */

const D = (value: number) => new Prisma.Decimal(value)

function makeService(options: {
    receiptStatus: GoodsReceiptStatus
    receivedQty: number
    /** Dòng nhận này đã được phân bổ cho các nguồn dự kiến KHÁC bao nhiêu. */
    allocatedElsewhere: number
    expectedQty: number
    fulfilledQty: number
}) {
    const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        expectedSupply: {
            findUnique: jest.fn().mockResolvedValue({
                id: 'exp-1',
                status: 'OPEN',
                productId: 'P',
                ownerPartyId: 'O',
                warehouseId: 'A',
                warehouseAreaId: null,
                expectedActualQty: D(options.expectedQty),
                fulfilledActualQty: D(options.fulfilledQty),
            }),
            update: jest.fn(),
        },
        goodsReceiptLine: {
            findFirst: jest.fn().mockResolvedValue({
                id: 'grl-1',
                actualQty: D(options.receivedQty),
                goodsReceipt: { warehouseId: 'A', status: options.receiptStatus },
            }),
        },
        expectedSupplyAllocation: {
            findUnique: jest.fn().mockResolvedValue(null),
            aggregate: jest.fn().mockResolvedValue({ _sum: { actualQty: D(options.allocatedElsewhere) } }),
            create: jest.fn().mockImplementation(({ data }) => Promise.resolve(data)),
        },
    }
    const prisma: any = { $transaction: (fn: any) => fn(tx) }
    const service = new WarehouseOperationsService(prisma, {} as any, {} as any, {} as any)
    const allocate = (allocatedQty: number) =>
        service.allocateExpected('exp-1', { goodsReceiptId: 'gr-1', allocatedQty } as any)
    return { allocate, tx }
}

describe('WarehouseOperationsService.allocateExpected', () => {
    it('từ chối phiếu nhập chưa được kho xác nhận', async () => {
        const { allocate, tx } = makeService({
            receiptStatus: GoodsReceiptStatus.DRAFT,
            receivedQty: 100,
            allocatedElsewhere: 0,
            expectedQty: 100,
            fulfilledQty: 0,
        })

        await expect(allocate(50)).rejects.toMatchObject({
            response: { code: 'EXPECTED_ALLOCATION_RECEIPT_NOT_CONFIRMED' },
        })
        expect(tx.expectedSupplyAllocation.create).not.toHaveBeenCalled()
    })

    it('không cho một dòng nhận đáp ứng vượt lượng đã nhận qua nhiều nguồn dự kiến', async () => {
        // Nhận 100, đã phân bổ 70 cho nguồn khác → chỉ còn 30 cho nguồn này.
        const { allocate, tx } = makeService({
            receiptStatus: GoodsReceiptStatus.CONFIRMED,
            receivedQty: 100,
            allocatedElsewhere: 70,
            expectedQty: 100,
            fulfilledQty: 0,
        })

        await expect(allocate(50)).rejects.toMatchObject({
            response: { code: 'EXPECTED_ALLOCATION_EXCEEDS_REMAINDER' },
        })
        expect(tx.expectedSupplyAllocation.create).not.toHaveBeenCalled()
    })

    it('phân bổ đúng phần còn lại của dòng nhận thì ghi nhận', async () => {
        const { allocate, tx } = makeService({
            receiptStatus: GoodsReceiptStatus.CONFIRMED,
            receivedQty: 100,
            allocatedElsewhere: 70,
            expectedQty: 100,
            fulfilledQty: 0,
        })

        await allocate(30)

        expect(tx.expectedSupplyAllocation.create).toHaveBeenCalledTimes(1)
        expect(tx.expectedSupply.update).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ fulfilledActualQty: D(30), status: 'PARTIALLY_FULFILLED' }),
            }),
        )
    })
})
