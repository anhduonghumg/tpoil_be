import { InventoryPostingKind, Prisma } from '@prisma/client'
import { SalesIssuePostingService } from './sales-issue-posting.service'
import { PurchaseTermCostLayerService } from 'src/modules/purchases/purchase-term/purchase-term-cost-layer.service'

/**
 * Nhập hàng bán bị trả lại: hàng về ĐÚNG các lô đã xuất ở lệnh gốc, không vượt phần lô đó đã
 * xuất trừ phần đã nhận trả trước; giá vốn trả về đúng đơn giá lúc xuất.
 */

const D = (value: number) => new Prisma.Decimal(value)

function makeTx(options: {
    lots: Array<{ lotId: string; qty: number }>
    alreadyReturned?: Array<{ lotId: string; qty: number }>
}) {
    const allocations: any[] = []
    const tx: any = {
        $executeRaw: jest.fn(),
        salesReturn: {
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                id: 'r1',
                returnNo: 'NT1',
                warehouseId: 'w1',
                lines: [
                    {
                        id: 'rl1',
                        lineNo: 1,
                        salesDeliveryLineId: 'dl1',
                        deliveryLine: {
                            orderLine: { productId: 'p1' },
                            lotAllocations: options.lots.map((lot) => ({
                                inventoryLotId: lot.lotId,
                                ownerPartyId: 'owner',
                                actualQty: D(lot.qty),
                            })),
                        },
                    },
                ],
            }),
        },
        salesReturnLotAllocation: {
            groupBy: jest.fn().mockResolvedValue(
                (options.alreadyReturned ?? []).map((row) => ({
                    inventoryLotId: row.lotId,
                    _sum: { actualQty: D(row.qty) },
                })),
            ),
            create: jest.fn().mockImplementation(({ data }) => {
                allocations.push(data)
                return Promise.resolve(data)
            }),
        },
    }
    return { tx, allocations }
}

function makeService() {
    const inventory: any = { post: jest.fn().mockResolvedValue({ id: 'posting' }) }
    const costLayers: any = { returnConsumeInTx: jest.fn() }
    return { service: new SalesIssuePostingService(inventory, costLayers), inventory, costLayers }
}

describe('SalesIssuePostingService.postReturn', () => {
    it('nhận trả chia theo các lô đã xuất và ghi bút toán SALES_RETURN tăng tồn', async () => {
        const { tx, allocations } = makeTx({ lots: [{ lotId: 'L2', qty: 300 }, { lotId: 'L1', qty: 700 }] })
        const { service, inventory, costLayers } = makeService()
        await service.postReturn(tx, {
            salesReturnId: 'r1',
            lines: [{ salesReturnLineId: 'rl1', actualQty: 500, v15Qty: 490 }],
            effectiveAt: new Date(),
        })
        expect(allocations.map((row) => [row.inventoryLotId, row.actualQty.toString()])).toEqual([
            ['L2', '300'],
            ['L1', '200'],
        ])
        // V15 chia theo tỷ lệ, dòng cuối nhận phần còn lại để tổng khớp đúng 490.
        const v15Total = allocations.reduce((sum, row) => sum.plus(row.v15Qty), D(0))
        expect(v15Total.toString()).toBe('490')
        expect(inventory.post).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({
                kind: InventoryPostingKind.SALES_RETURN,
                source: { salesReturnId: 'r1' },
                lines: [
                    expect.objectContaining({ inventoryLotId: 'L2', actualQtyDelta: D(300) }),
                    expect.objectContaining({ inventoryLotId: 'L1', actualQtyDelta: D(200) }),
                ],
            }),
        )
        expect(costLayers.returnConsumeInTx).toHaveBeenCalledWith(
            tx,
            [
                expect.objectContaining({ salesDeliveryLineId: 'dl1', inventoryLotId: 'L2', actualQty: D(300) }),
                expect.objectContaining({ salesDeliveryLineId: 'dl1', inventoryLotId: 'L1', actualQty: D(200) }),
            ],
            expect.any(Date),
        )
    })

    it('không nhận quá phần còn trả được (đã trừ lần trả trước)', async () => {
        const { tx } = makeTx({ lots: [{ lotId: 'L1', qty: 1000 }], alreadyReturned: [{ lotId: 'L1', qty: 800 }] })
        const { service } = makeService()
        await expect(
            service.postReturn(tx, {
                salesReturnId: 'r1',
                lines: [{ salesReturnLineId: 'rl1', actualQty: 300 }],
                effectiveAt: new Date(),
            }),
        ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'SALES_RETURN_EXCEEDS_ISSUED' }) })
    })

    it('không nhận gì (tất cả bằng 0) thì báo — phải hủy phiếu thay vì xác nhận', async () => {
        const { tx } = makeTx({ lots: [{ lotId: 'L1', qty: 1000 }] })
        const { service } = makeService()
        await expect(
            service.postReturn(tx, {
                salesReturnId: 'r1',
                lines: [{ salesReturnLineId: 'rl1', actualQty: 0 }],
                effectiveAt: new Date(),
            }),
        ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'SALES_RETURN_EMPTY' }) })
    })
})

describe('PurchaseTermCostLayerService.returnConsumeInTx', () => {
    it('trả về lớp giá vốn theo ĐÚNG đơn giá lúc xuất, không theo giá hiện tại của lớp', async () => {
        const created: any[] = []
        const updated: any[] = []
        const tx: any = {
            inventoryCostLayer: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'layer1',
                    // Giá hiện tại của lớp: 30.000/đv — khác giá lúc xuất.
                    remainingActualQty: D(1000),
                    remainingValue: D(30_000_000),
                }),
                update: jest.fn().mockImplementation(({ data }) => {
                    updated.push(data)
                    return Promise.resolve({})
                }),
            },
            costLayerEntry: {
                // Lúc xuất: 1.000 đv giá vốn 20.000/đv.
                findMany: jest.fn().mockResolvedValue([{ actualQtyDelta: D(-1000), valueDelta: D(-20_000_000) }]),
                findUnique: jest.fn().mockResolvedValue(null),
                create: jest.fn().mockImplementation(({ data }) => {
                    created.push(data)
                    return Promise.resolve(data)
                }),
            },
        }
        const service = new PurchaseTermCostLayerService({} as any)
        await service.returnConsumeInTx(
            tx,
            [{ salesReturnLineId: 'rl1', salesDeliveryLineId: 'dl1', inventoryLotId: 'L1', ownerPartyId: 'o', actualQty: D(500) }],
            new Date(),
        )
        expect(created[0]).toEqual(
            expect.objectContaining({ type: 'RETURN', actualQtyDelta: D(500), valueDelta: D(10_000_000), salesDeliveryLineId: 'dl1' }),
        )
        expect(updated[0]).toEqual(
            expect.objectContaining({ remainingActualQty: D(1500), remainingValue: D(40_000_000) }),
        )
    })
})
