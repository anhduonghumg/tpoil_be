import { NotificationRecipientStatus, NotificationWorkItemStatus } from '@prisma/client'
import type { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationsService } from './notifications.service'

describe('notification summary menu work counts', () => {
    const makeService = (groups: Array<{ action: string; _count: { _all: number } }>) => {
        const prisma = {
            notificationRecipient: {
                count: jest.fn().mockResolvedValue(2),
                findMany: jest.fn().mockResolvedValue([
                    { status: NotificationRecipientStatus.READ, actionRequired: true, notification: { tab: 'SALES' } },
                ]),
            },
            notificationWorkItem: { groupBy: jest.fn().mockResolvedValue(groups) },
        }
        return { service: new NotificationsService(prisma as unknown as PrismaService), prisma }
    }

    it('counts the whole assigned queue and merges actions belonging to the same menu', async () => {
        const { service, prisma } = makeService([
            { action: 'APPROVE_SALES_ORDER', _count: { _all: 80 } },
            { action: 'PLAN_PURCHASE_PAYMENT', _count: { _all: 3 } },
            { action: 'PROCESS_PURCHASE_PAYMENT', _count: { _all: 4 } },
            { action: 'CONFIRM_PURCHASE_RECEIPT', _count: { _all: 5 } },
            { action: 'CONFIRM_SALES_DELIVERY', _count: { _all: 6 } },
            { action: 'CONFIRM_SALES_RETURN', _count: { _all: 2 } },
            { action: 'REVIEW_PURCHASE_PAYMENT', _count: { _all: 1 } },
            { action: 'UNMAPPED_ACTION', _count: { _all: 9 } },
        ])
        const summary = await service.summary('user-a')
        expect(summary.menuCounts).toEqual({
            '/sales/approvals': 80,
            '/banking/payments': 7,
            '/operations/inventory-receipts': 5,
            '/sales/deliveries': 8,
            '/banking/payment-approvals': 1,
        })
        expect(summary.openWorkItems).toBe(110)
        expect(summary.unread).toBe(2)
        expect(prisma.notificationWorkItem.groupBy).toHaveBeenCalledWith({
            by: ['action'],
            where: {
                userId: 'user-a',
                status: NotificationWorkItemStatus.OPEN,
                notification: { OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] },
            },
            _count: { _all: true },
        })
    })

    it('returns no badges when this user has no open work, including observer administrators', async () => {
        const { service } = makeService([])
        expect(await service.summary('observer-admin')).toMatchObject({ openWorkItems: 0, menuCounts: {} })
    })

    it('keeps completed work out of subsequent summaries without tying counts to unread notifications', async () => {
        const { service, prisma } = makeService([{ action: 'APPROVE_SALES_ORDER', _count: { _all: 1 } }])
        expect((await service.summary('user-a')).menuCounts['/sales/approvals']).toBe(1)
        prisma.notificationWorkItem.groupBy.mockResolvedValue([])
        expect((await service.summary('user-a')).menuCounts).toEqual({})
        expect(prisma.notificationRecipient.count).toHaveBeenCalledTimes(2)
    })
})
