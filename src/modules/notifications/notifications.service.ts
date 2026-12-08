import { Injectable, NotFoundException } from '@nestjs/common'
import { NotificationRecipientStatus, NotificationWorkItemStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { RegisterNotificationDeviceDto } from './dto/notification-device.dto'
import { UpdateNotificationPreferenceDto } from './dto/notification-preference.dto'

@Injectable()
export class NotificationsService {
    constructor(private readonly prisma: PrismaService) {}

    async list(
        userId: string,
        input: { unreadOnly?: boolean; cursor?: string; limit?: number; tab?: string; kind?: string },
    ) {
        const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
        const now = new Date()
        const rows = await this.prisma.notificationRecipient.findMany({
            where: {
                userId,
                status: input.unreadOnly ? NotificationRecipientStatus.UNREAD : { not: NotificationRecipientStatus.ARCHIVED },
                notification: {
                    ...(input.tab ? { tab: input.tab } : {}),
                    ...(input.kind ? { kind: input.kind } : {}),
                    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
                },
            },
            include: {
                notification: {
                    include: {
                        recipients: {
                            where: { userId },
                            select: { id: true, status: true, readAt: true, actionRequired: true, createdAt: true },
                            take: 1,
                        },
                    },
                },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: limit + 1,
            ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
        })
        const hasMore = rows.length > limit
        const items = rows.slice(0, limit)
        return {
            items: items.map((row) => ({
                ...row.notification,
                id: row.id,
                notificationId: row.notification.id,
                status: row.status,
                readAt: row.readAt,
                createdAt: row.createdAt,
                recipientId: row.id,
                actionRequired: row.actionRequired,
            })),
            nextCursor: hasMore ? items.at(-1)?.id ?? null : null,
        }
    }

    async unreadCount(userId: string) {
        const now = new Date()
        const count = await this.prisma.notificationRecipient.count({
            where: {
                userId,
                status: NotificationRecipientStatus.UNREAD,
                notification: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
            },
        })
        return { count }
    }

    async summary(userId: string) {
        const now = new Date()
        const [unread, workItemGroups, rows] = await Promise.all([
            this.unreadCount(userId),
            this.prisma.notificationWorkItem.groupBy({
                by: ['action'],
                where: {
                    userId,
                    status: NotificationWorkItemStatus.OPEN,
                    notification: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
                },
                _count: { _all: true },
            }),
            this.prisma.notificationRecipient.findMany({
                where: {
                    userId,
                    status: { not: NotificationRecipientStatus.ARCHIVED },
                    notification: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
                },
                select: { status: true, actionRequired: true, notification: { select: { tab: true } } },
            }),
        ])
        const tabs: Record<string, { unread: number; actionRequired: number; total: number }> = {}
        for (const row of rows) {
            const tab = row.notification.tab
            const current = tabs[tab] ?? { unread: 0, actionRequired: 0, total: 0 }
            current.total += 1
            if (row.status === NotificationRecipientStatus.UNREAD) current.unread += 1
            if (row.actionRequired) current.actionRequired += 1
            tabs[tab] = current
        }
        // Count assigned work, independently of notification read/archive state. Grouping
        // in the database includes the entire queue, rather than the first UI page.
        const menuPaths: Record<string, string> = {
            APPROVE_SALES_ORDER: '/sales/approvals',
            FIX_SALES_ORDER: '/sales/orders',
            APPROVE_SALES_WITHDRAWAL: '/sales/withdrawals',
            FIX_SALES_WITHDRAWAL: '/sales/withdrawals',
            REVIEW_PURCHASE_PAYMENT: '/banking/approvals',
            // Khóa phải trùng đường dẫn mục menu để hiện số việc trên menu.
            PLAN_PURCHASE_PAYMENT: '/banking/payments',
            PROCESS_PURCHASE_PAYMENT: '/banking/payments',
            REVIEW_PURCHASE_ORDER: '/commercial-purchases/lots',
            CREATE_PURCHASE_FOR_SALES_ORDER: '/commercial-purchases/retail',
            CONFIRM_PURCHASE_RECEIPT: '/operations/inventory-receipts',
            CONFIRM_LOT_WITHDRAWAL: '/operations/warehouse-dashboard',
            RECORD_SUPPLIER_REFUND: '/banking/reconcile',
            CONFIRM_SALES_DELIVERY: '/sales/deliveries',
            FIX_SALES_DELIVERY: '/sales/deliveries',
            CONFIRM_SALES_RETURN: '/sales/deliveries',
            RETRY_SALES_INVOICE: '/sales/invoices',
            VIEW_SALES_TRANSPORT_REQUEST: '/operations/sales-transport-requests',
            REGISTER_CHARTER_COSTS: '/operations/charter-orders',
            COMPLETE_TERM_CHARTER: '/operations/charter-orders',
            APPROVE_INSURANCE_PAYMENT: '/banking/approvals',
            PAY_INSURANCE_PAYMENT: '/banking/payments',
            FIX_INSURANCE_PAYMENT: '/operations/charter-insurances',
        }
        const menuCounts: Record<string, number> = {}
        let openWorkItems = 0
        for (const group of workItemGroups) {
            const count = group._count._all
            openWorkItems += count
            const path = menuPaths[group.action]
            if (path) menuCounts[path] = (menuCounts[path] ?? 0) + count
        }
        return { unread: unread.count, openWorkItems, tabs, menuCounts }
    }

    async workItems(userId: string, input: { cursor?: string; limit?: number }) {
        const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
        const now = new Date()
        const rows = await this.prisma.notificationWorkItem.findMany({
            where: {
                userId,
                status: NotificationWorkItemStatus.OPEN,
                notification: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
            },
            include: {
                notification: {
                    include: {
                        recipients: {
                            where: { userId },
                            select: { id: true, status: true, readAt: true, actionRequired: true, createdAt: true },
                            take: 1,
                        },
                    },
                },
            },
            orderBy: [{ dueAt: 'asc' }, { createdAt: 'desc' }],
            take: limit + 1,
            ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
        })
        const hasMore = rows.length > limit
        const items = rows.slice(0, limit)
        return {
            items: items.flatMap((item) => {
                if (!item.notification) return []
                const recipient = item.notification.recipients[0]
                return [{
                    ...item.notification,
                    id: recipient?.id ?? item.notification.id,
                    notificationId: item.notification.id,
                    status: recipient?.status ?? NotificationRecipientStatus.READ,
                    readAt: recipient?.readAt ?? null,
                    actionRequired: recipient?.actionRequired ?? true,
                    workItemId: item.id,
                    action: item.action,
                    dueAt: item.dueAt,
                    workItemStatus: item.status,
                    createdAt: recipient?.createdAt ?? item.createdAt,
                }]
            }),
            nextCursor: hasMore ? items.at(-1)?.id ?? null : null,
        }
    }

    /** Chuông: vài việc cần xử lý và các tin mới nhất (cập nhật lẫn cảnh báo, trừ tin đã thành việc). */
    async quick(userId: string) {
        const now = new Date()
        const [tasks, updates] = await Promise.all([
            this.workItems(userId, { limit: 3 }),
            this.prisma.notificationRecipient.findMany({
                where: {
                    userId,
                    actionRequired: false,
                    status: { not: NotificationRecipientStatus.ARCHIVED },
                    notification: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
                },
                include: { notification: true },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                take: 5,
            }),
        ])
        return {
            tasks: tasks.items,
            updates: updates.map((row) => ({
                ...row.notification,
                id: row.id,
                notificationId: row.notification.id,
                status: row.status,
                readAt: row.readAt,
                createdAt: row.createdAt,
                recipientId: row.id,
                actionRequired: row.actionRequired,
            })),
        }
    }

    async markRead(userId: string, recipientId: string) {
        const result = await this.prisma.notificationRecipient.updateMany({
            where: { id: recipientId, userId, status: NotificationRecipientStatus.UNREAD },
            data: { status: NotificationRecipientStatus.READ, readAt: new Date() },
        })
        if (!result.count) {
            const exists = await this.prisma.notificationRecipient.findFirst({
                where: { id: recipientId, userId },
                select: { id: true },
            })
            if (!exists) throw new NotFoundException('NOTIFICATION_NOT_FOUND')
        }
        return { ok: true }
    }

    async markAllRead(userId: string) {
        const result = await this.prisma.notificationRecipient.updateMany({
            where: { userId, status: NotificationRecipientStatus.UNREAD },
            data: { status: NotificationRecipientStatus.READ, readAt: new Date() },
        })
        return { updated: result.count }
    }

    async archive(userId: string, recipientId: string) {
        const result = await this.prisma.notificationRecipient.updateMany({
            where: { id: recipientId, userId, status: { not: NotificationRecipientStatus.ARCHIVED } },
            data: { status: NotificationRecipientStatus.ARCHIVED, archivedAt: new Date() },
        })
        if (!result.count) throw new NotFoundException('NOTIFICATION_NOT_FOUND')
        return { ok: true }
    }

    preferences(userId: string) {
        return this.prisma.notificationPreference.findMany({
            where: { userId },
            orderBy: { category: 'asc' },
        })
    }

    updatePreference(userId: string, dto: UpdateNotificationPreferenceDto) {
        return this.prisma.notificationPreference.upsert({
            where: { userId_category: { userId, category: dto.category } },
            create: {
                userId,
                category: dto.category,
                inAppEnabled: dto.inAppEnabled ?? true,
                pushEnabled: dto.pushEnabled ?? true,
                emailEnabled: dto.emailEnabled ?? false,
                muteUntil: dto.muteUntil ? new Date(dto.muteUntil) : null,
            },
            update: {
                ...(dto.inAppEnabled === undefined ? {} : { inAppEnabled: dto.inAppEnabled }),
                ...(dto.pushEnabled === undefined ? {} : { pushEnabled: dto.pushEnabled }),
                ...(dto.emailEnabled === undefined ? {} : { emailEnabled: dto.emailEnabled }),
                ...(dto.muteUntil === undefined ? {} : { muteUntil: dto.muteUntil ? new Date(dto.muteUntil) : null }),
            },
        })
    }

    async registerDevice(userId: string, dto: RegisterNotificationDeviceDto) {
        if (dto.pushToken) {
            await this.prisma.notificationDevice.updateMany({
                where: { pushToken: dto.pushToken, NOT: { userId, deviceId: dto.deviceId } },
                data: { pushToken: null, enabled: false },
            })
        }
        return this.prisma.notificationDevice.upsert({
            where: { userId_deviceId: { userId, deviceId: dto.deviceId } },
            create: {
                userId,
                deviceId: dto.deviceId,
                platform: dto.platform,
                pushProvider: dto.pushProvider,
                pushToken: dto.pushToken,
                appVersion: dto.appVersion,
                locale: dto.locale ?? 'vi-VN',
            },
            update: {
                platform: dto.platform,
                pushProvider: dto.pushProvider,
                pushToken: dto.pushToken,
                appVersion: dto.appVersion,
                locale: dto.locale ?? 'vi-VN',
                enabled: true,
                lastSeenAt: new Date(),
            },
        })
    }

    disableDevice(userId: string, deviceId: string) {
        return this.prisma.notificationDevice.updateMany({
            where: { userId, deviceId },
            data: { enabled: false, pushToken: null },
        })
    }
}
