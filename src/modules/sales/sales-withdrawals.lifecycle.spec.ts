import {
    Prisma,
    SalesApprovalStatus,
    SalesDeliveryStatus,
    SalesOrderSupplySource,
    SalesWithdrawalStatus,
} from '@prisma/client'
import { SalesWithdrawalsService } from './sales-withdrawals.service'

/**
 * Phiếu rút phải đi cùng trạng thái của những gì bao quanh nó:
 *  - kho hủy lệnh xuất đã ghi nhận → phiếu không được đứng ở "Đã xuất";
 *  - đơn lô bị hủy → phiếu còn dở phải hủy theo.
 */

const D = (value: number) => new Prisma.Decimal(value)
const actor = { userId: 'u1', permissions: [], scopes: [] } as any

function makeService(options: { status?: SalesWithdrawalStatus; deliveries?: SalesDeliveryStatus[] } = {}) {
    const tx: any = {
        salesLotWithdrawalRequest: {
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                id: 'wr1',
                requestNo: 'RL1',
                status: options.status ?? SalesWithdrawalStatus.ISSUED,
                requestDate: new Date('2026-09-10'),
                customerPartyId: 'cust',
                salesOrderId: 'lot1',
                salesOrder: { legalEntityId: 'le' },
                lines: [
                    {
                        id: 'wl1',
                        productId: 'p1',
                        warehouseId: 'w1',
                        salesOrderLineId: 'ol1',
                        warehouse: { legalEntity: { partyId: 'le-party' } },
                        orderLine: { supplySource: SalesOrderSupplySource.TP, preferredSupplierPartyId: null },
                    },
                ],
                deliveries: (options.deliveries ?? [SalesDeliveryStatus.VOIDED]).map((status, index) => ({
                    id: `d${index + 1}`,
                    status,
                })),
            }),
            update: jest.fn().mockResolvedValue({}),
            findMany: jest.fn(),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        salesDelivery: {
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                id: 'rev1',
                warehouseId: 'w1',
                lines: [{ lineNo: 1, salesOrderLineId: 'ol1', plannedActualQty: D(3000), plannedV15Qty: null }],
            }),
        },
        documentSequence: { upsert: jest.fn().mockResolvedValue({ currentNo: 3 }) },
        inventoryReservation: { create: jest.fn().mockResolvedValue({ id: 'res-rev' }) },
        salesApprovalRequest: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    }
    const reservations = {
        reserveOrder: jest.fn().mockResolvedValue({ fullyReserved: true, lines: [] }),
        reserveWithdrawalLine: jest.fn().mockResolvedValue({ lineNo: 1, allocations: [], shortageQty: D(0) }),
    }
    const events = { record: jest.fn() }
    const outbox = { emit: jest.fn() }
    const service = new SalesWithdrawalsService(
        {} as any,
        {} as any,
        {} as any,
        events as any,
        {} as any,
        reservations as any,
        outbox as any,
    )
    return { service, tx, reservations, events, outbox }
}

describe('SalesWithdrawalsService.onDeliveryVoided', () => {
    it('có lệnh bổ sung: giữ hàng dưới phiếu rút rồi quay về "Kho đang xuất"', async () => {
        const { service, tx, reservations } = makeService()
        const status = await service.onDeliveryVoided(tx, 'wr1', 'rev1', actor)
        expect(status).toBe(SalesWithdrawalStatus.WAREHOUSE_PROCESSING)
        expect(tx.inventoryReservation.create).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ withdrawalRequestId: 'wr1' }) }),
        )
        expect(reservations.reserveWithdrawalLine).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({ withdrawalRequestLineId: 'wl1', requestedQty: D(3000) }),
        )
        expect(reservations.reserveOrder).not.toHaveBeenCalled()
    })

    it('lệnh bổ sung không giữ đủ hàng thì báo lỗi (cả thao tác hủy được rollback)', async () => {
        const { service, tx, reservations } = makeService()
        reservations.reserveWithdrawalLine.mockResolvedValueOnce({ lineNo: 1, allocations: [], shortageQty: D(500) })
        await expect(service.onDeliveryVoided(tx, 'wr1', 'rev1', actor)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'WITHDRAWAL_REVISION_STOCK_INSUFFICIENT' }),
        })
    })

    it('không lệnh bổ sung và không còn lệnh xuất nào: phiếu hủy, đơn lô giữ lại phần trả về', async () => {
        const { service, tx, reservations } = makeService({ deliveries: [SalesDeliveryStatus.VOIDED] })
        const status = await service.onDeliveryVoided(tx, 'wr1', null, actor)
        expect(status).toBe(SalesWithdrawalStatus.CANCELLED)
        expect(reservations.reserveOrder).toHaveBeenCalledWith(tx, 'lot1', actor)
        expect(tx.salesLotWithdrawalRequest.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: SalesWithdrawalStatus.CANCELLED }) }),
        )
    })

    it('phiếu nhiều kho, kho kia đã xuất xong: vẫn là "Đã xuất"', async () => {
        const { service, tx } = makeService({
            deliveries: [SalesDeliveryStatus.VOIDED, SalesDeliveryStatus.POSTED],
        })
        expect(await service.onDeliveryVoided(tx, 'wr1', null, actor)).toBe(SalesWithdrawalStatus.ISSUED)
        expect(tx.salesLotWithdrawalRequest.update).not.toHaveBeenCalled()
    })

    it('kho kia chưa xuất: quay về "Kho đang xuất"', async () => {
        const { service, tx } = makeService({
            deliveries: [SalesDeliveryStatus.VOIDED, SalesDeliveryStatus.READY],
        })
        expect(await service.onDeliveryVoided(tx, 'wr1', null, actor)).toBe(SalesWithdrawalStatus.WAREHOUSE_PROCESSING)
    })
})

describe('SalesWithdrawalsService.submit — lô nguồn còn hoạt động', () => {
    function makeSubmit(lotStatus: string) {
        const tx: any = {
            salesLotWithdrawalRequest: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'wr1',
                    status: SalesWithdrawalStatus.DRAFT,
                    salesOrderId: 'lot1',
                    vehiclePlate: '29C-1',
                    driverName: 'Lái A',
                    approvalCycle: 0,
                    lines: [{ salesOrderLineId: 'ol1', requestedQty: D(1000) }],
                    customer: { name: 'Khách A', status: 'Active' },
                    salesOrder: { id: 'lot1', orderNo: 'BH-LOT', status: lotStatus, kind: 'LOT' },
                }),
            },
        }
        const service = new SalesWithdrawalsService(
            { $transaction: (fn: any) => fn(tx) } as any,
            { balanceForLine: jest.fn().mockResolvedValue({ remainingQty: '5000' }) } as any,
            {} as any,
            { record: jest.fn() } as any,
            {} as any,
            {} as any,
            { emit: jest.fn() } as any,
        )
        return service
    }

    it.each(['CANCELLED', 'COMPLETED', 'PENDING_REVIEW'])('chặn khi đơn lô nguồn đang %s', async (lotStatus) => {
        await expect(makeSubmit(lotStatus).submit('wr1', actor)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'WITHDRAWAL_SOURCE_NOT_ACTIVE_LOT' }),
        })
    })
})

describe('SalesWithdrawalsService.cancelForLotOrder', () => {
    it('hủy mọi phiếu còn dở của đơn lô và đóng yêu cầu duyệt của chúng', async () => {
        const { service, tx, events, outbox } = makeService()
        tx.salesLotWithdrawalRequest.findMany.mockResolvedValue([
            { id: 'wr1', requestNo: 'RL1', status: SalesWithdrawalStatus.RESERVED, version: 2, createdById: 'sale' },
            { id: 'wr2', requestNo: 'RL2', status: SalesWithdrawalStatus.PENDING_REVIEW, version: 1, createdById: 'sale' },
        ])
        const count = await service.cancelForLotOrder(tx, 'lot1', actor, 'Khách hủy lô')
        expect(count).toBe(2)
        expect(tx.salesLotWithdrawalRequest.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    salesOrderId: 'lot1',
                    status: { notIn: [SalesWithdrawalStatus.ISSUED, SalesWithdrawalStatus.CANCELLED] },
                },
            }),
        )
        expect(tx.salesApprovalRequest.updateMany).toHaveBeenCalledWith({
            where: { withdrawalRequestId: { in: ['wr1', 'wr2'] }, status: SalesApprovalStatus.PENDING },
            data: { status: SalesApprovalStatus.CANCELLED },
        })
        expect(tx.salesLotWithdrawalRequest.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: { in: ['wr1', 'wr2'] } },
                data: expect.objectContaining({ status: SalesWithdrawalStatus.CANCELLED }),
            }),
        )
        expect(events.record).toHaveBeenCalledTimes(2)
        expect(outbox.emit).toHaveBeenCalledTimes(2)
    })

    it('không có phiếu nào thì không làm gì', async () => {
        const { service, tx } = makeService()
        tx.salesLotWithdrawalRequest.findMany.mockResolvedValue([])
        expect(await service.cancelForLotOrder(tx, 'lot1', actor, 'x')).toBe(0)
        expect(tx.salesLotWithdrawalRequest.updateMany).not.toHaveBeenCalled()
    })
})
