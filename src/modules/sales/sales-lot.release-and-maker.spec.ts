import { ForbiddenException } from '@nestjs/common'
import { Prisma, SalesApprovalStatus } from '@prisma/client'
import { SalesReservationService } from './sales-reservation.service'
import { SalesLotService } from './sales-lot.service'
import { assertNotMaker } from './sales-maker-checker'

const D = (value: number) => new Prisma.Decimal(value)
const actor = { userId: 'u1', permissions: [] } as any

describe('SalesReservationService.trimLotMaster', () => {
    function make(position: { total: number; issued: number; adjusted: number }, lines: Array<{ id: string; qty: number; withdrawal?: boolean }>) {
        const released: Array<{ id: string; qty: string }> = []
        const tx: any = {
            salesLotPosition: {
                findUnique: jest.fn().mockResolvedValue({
                    totalQty: D(position.total),
                    issuedQty: D(position.issued),
                    adjustedQty: D(position.adjusted),
                }),
            },
            inventoryReservationLine: {
                findMany: jest.fn().mockResolvedValue(
                    lines.map((line) => ({
                        id: line.id,
                        activeActualQty: D(line.qty),
                        activeV15Qty: null,
                        reservation: { withdrawalRequestId: line.withdrawal ? 'wr' : null },
                    })),
                ),
            },
        }
        const inventory: any = {
            releaseReservationLine: jest.fn().mockImplementation((_tx, args) => {
                released.push({ id: args.reservationLineId, qty: args.actualQty.toString() })
                return Promise.resolve()
            }),
        }
        const service = new SalesReservationService(inventory, { record: jest.fn() } as any)
        return { service, tx, released }
    }

    it('lô 10.000, giảm 3.000, đang giữ 10.000 ở đầu lô → nhả đúng 3.000', async () => {
        const { service, tx, released } = make({ total: 10000, issued: 0, adjusted: 3000 }, [{ id: 'm1', qty: 10000 }])
        await service.trimLotMaster(tx, { salesOrderLineId: 'ol1', idempotencyPrefix: 'x', actor, reason: 'r' })
        expect(released).toEqual([{ id: 'm1', qty: '3000' }])
    })

    it('không bao giờ nhả hàng đang giữ cho lần rút đã duyệt', async () => {
        // Còn phải phục vụ 10.000 − 6.000 = 4.000; lần rút giữ 3.000, đầu lô giữ 4.000 → thừa 3.000,
        // chỉ được nhả từ đầu lô.
        const { service, tx, released } = make({ total: 10000, issued: 0, adjusted: 6000 }, [
            { id: 'w1', qty: 3000, withdrawal: true },
            { id: 'm1', qty: 4000 },
        ])
        await service.trimLotMaster(tx, { salesOrderLineId: 'ol1', idempotencyPrefix: 'x', actor, reason: 'r' })
        expect(released).toEqual([{ id: 'm1', qty: '3000' }])
    })

    it('đang giữ vừa đủ thì không nhả gì', async () => {
        const { service, tx, released } = make({ total: 10000, issued: 6000, adjusted: 0 }, [{ id: 'm1', qty: 4000 }])
        await service.trimLotMaster(tx, { salesOrderLineId: 'ol1', idempotencyPrefix: 'x', actor, reason: 'r' })
        expect(released).toEqual([])
    })
})

describe('SalesLotService.decideAdjustment', () => {
    function make(requestedById: string) {
        const tx: any = {
            salesLotAdjustment: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'adj1',
                    status: SalesApprovalStatus.PENDING,
                    qty: D(1000),
                    requestedById,
                    salesLotPositionId: 'pos1',
                    position: { salesOrderLineId: 'ol1' },
                }),
                update: jest.fn(),
                findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'adj1' }),
            },
            salesLotPosition: { update: jest.fn() },
            salesOrderLine: { findUniqueOrThrow: jest.fn().mockResolvedValue({ salesOrderId: 'lot1' }) },
        }
        const reservations: any = { trimLotMaster: jest.fn() }
        const service = new SalesLotService({ $transaction: (fn: any) => fn(tx) } as any, { record: jest.fn() } as any, reservations)
        jest.spyOn(service, 'balanceForLine').mockResolvedValue({ remainingQty: '5000' } as any)
        jest.spyOn(service, 'closeIfComplete').mockResolvedValue(null)
        return { service, tx, reservations }
    }

    it('duyệt: nhả phần giữ vượt quá lượng lô còn lại', async () => {
        const { service, reservations } = make('sale')
        await service.decideAdjustment('adj1', 'APPROVED', {} as any, actor)
        expect(reservations.trimLotMaster).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ salesOrderLineId: 'ol1' }),
        )
    })

    it('người lập không được tự duyệt', async () => {
        const { service } = make('u1')
        await expect(service.decideAdjustment('adj1', 'APPROVED', {} as any, actor)).rejects.toBeInstanceOf(
            ForbiddenException,
        )
    })

    it('người lập vẫn được từ chối (rút lại) điều chỉnh của mình', async () => {
        const { service, reservations } = make('u1')
        await service.decideAdjustment('adj1', 'REJECTED', { decisionNote: 'Lập nhầm' } as any, actor)
        expect(reservations.trimLotMaster).not.toHaveBeenCalled()
    })
})

describe('assertNotMaker', () => {
    afterEach(() => {
        delete process.env.SALES_MAKER_CHECKER
    })

    it('chặn người lập', () => {
        expect(() => assertNotMaker({ userId: 'u1' }, ['u1'], 'phiếu')).toThrow(ForbiddenException)
    })

    it('quản trị hệ thống được miễn', () => {
        expect(() => assertNotMaker({ userId: 'u1', permissions: ['system.rbac.admin'] }, ['u1'], 'phiếu')).not.toThrow()
    })

    it('tắt được bằng SALES_MAKER_CHECKER=0', () => {
        process.env.SALES_MAKER_CHECKER = '0'
        expect(() => assertNotMaker({ userId: 'u1' }, ['u1'], 'phiếu')).not.toThrow()
    })
})
