import { NotificationOutboxStatus } from '@prisma/client'
import type { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationOutboxProcessor } from './notification-outbox.processor'
import { WORK_ITEMS_RESOLVED_EVENT } from './notification-outbox.service'
import { NotificationRecipientResolver } from './notification-recipient-resolver.service'

const userWith = (id: string, codes: string[]) => ({
    id,
    roleBindings: [{ role: { perms: codes.map((code) => ({ permission: { code } })) } }],
})

describe('NotificationRecipientResolver', () => {
    const resolver = (users: ReturnType<typeof userWith>[]) =>
        new NotificationRecipientResolver({ user: { findMany: jest.fn().mockResolvedValue(users) } } as unknown as PrismaService)

    it('treats a system administrator holding the business permission as an ordinary assignee', async () => {
        const result = await resolver([
            userWith('admin', ['system.rbac.admin', 'sales.approve_order']),
            userWith('viewer', ['sales.view']),
        ]).resolve({ recipientPermissionCodes: ['sales.approve_order'] })
        expect(result).toEqual({ userIds: ['admin'], actionUserIds: ['admin'] })
    })

    it('never notifies the actor, administrator or not', async () => {
        const result = await resolver([
            userWith('admin', ['system.rbac.admin', 'sales.approve_order']),
            userWith('approver', ['sales.approve_order']),
        ]).resolve({ recipientPermissionCodes: ['sales.approve_order'], excludeUserIds: ['admin'] })
        expect(result.userIds).toEqual(['approver'])
    })

    it('sends warehouse work to warehouse staff, not to the operations head who also holds warehouse rights', async () => {
        const result = await resolver([
            userWith('opsHead', ['operations.warehouse.manage', 'operations.charter.manage']),
            userWith('warehouse', ['operations.warehouse.manage']),
        ]).resolve({ recipientPermissionCodes: ['operations.warehouse.manage'] })
        expect(result.userIds).toEqual(['warehouse'])
    })

    it('keeps notifying the operations head about ship work', async () => {
        const result = await resolver([
            userWith('opsHead', ['operations.warehouse.manage', 'operations.charter.manage']),
            userWith('warehouse', ['operations.warehouse.manage']),
        ]).resolve({ recipientPermissionCodes: ['operations.charter.manage'] })
        expect(result.userIds).toEqual(['opsHead'])
    })

    it('gives the work item only to holders of actionPermissionCodes; other recipients are informed only', async () => {
        const result = await resolver([
            userWith('buyer', ['purchases.update']),
            userWith('bank', ['banking.update']),
        ]).resolve({ recipientUserIds: ['buyer'], recipientPermissionCodes: ['banking.update'], actionPermissionCodes: ['banking.update'] })
        expect(result.userIds.sort()).toEqual(['bank', 'buyer'])
        expect(result.actionUserIds).toEqual(['bank'])
    })

    it('drops direct recipients who are no longer active users', async () => {
        const result = await resolver([userWith('sale', [])]).resolve({ recipientUserIds: ['sale', 'left-company'] })
        expect(result.userIds).toEqual(['sale'])
    })
})

describe('NotificationOutboxProcessor silent work-item resolution', () => {
    it('closes the targeted work items without rendering or delivering a notification', async () => {
        const tx = {
            notificationWorkItem: {
                findMany: jest.fn().mockResolvedValue([{ notificationId: 'n1' }]),
                updateMany: jest.fn(),
            },
            notification: { updateMany: jest.fn() },
            notificationOutbox: { update: jest.fn() },
        }
        const prisma = { $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)) }
        const templates = { render: jest.fn() }
        const recipients = { resolve: jest.fn() }
        const processor = new NotificationOutboxProcessor(
            prisma as unknown as PrismaService,
            templates as any,
            recipients as any,
            { publish: jest.fn() } as any,
        )

        await (processor as any).process({
            id: 'o1',
            eventType: WORK_ITEMS_RESOLVED_EVENT,
            aggregateType: 'SALES_ORDER_APPROVAL',
            aggregateId: 'so1:STANDARD',
            attempts: 0,
            createdAt: new Date(),
            payload: {
                silent: true,
                resolveWorkItems: [
                    { sourceType: 'SALES_ORDER_APPROVAL', sourceId: 'so1:STANDARD', actions: ['APPROVE_SALES_ORDER'], sourceVersion: 2 },
                ],
            },
        })

        expect(templates.render).not.toHaveBeenCalled()
        expect(recipients.resolve).not.toHaveBeenCalled()
        expect(tx.notificationWorkItem.updateMany).toHaveBeenCalledWith({
            where: {
                sourceType: 'SALES_ORDER_APPROVAL',
                sourceId: 'so1:STANDARD',
                action: { in: ['APPROVE_SALES_ORDER'] },
                status: 'OPEN',
                OR: [{ sourceVersion: null }, { sourceVersion: { lte: 2 } }],
            },
            data: { status: 'COMPLETED', completedAt: expect.any(Date), sourceVersion: 2 },
        })
        expect(tx.notification.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: { in: ['n1'] }, expiresAt: null } }),
        )
        expect(tx.notificationOutbox.update).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: 'o1' }, data: expect.objectContaining({ status: NotificationOutboxStatus.PROCESSED }) }),
        )
    })
})
