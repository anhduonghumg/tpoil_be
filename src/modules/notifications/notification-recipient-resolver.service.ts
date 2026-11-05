import { Injectable } from '@nestjs/common'
import { PrismaService } from 'src/infra/prisma/prisma.service'

export type RecipientPayload = {
    recipientUserIds?: string[]
    recipientPermissionCodes?: string[]
    recipientPermissionPrefixes?: string[]
    excludeUserIds?: string[]
}

export type ResolvedNotificationRecipients = {
    /** Everyone who receives the notification. */
    userIds: string[]
    /** Recipients who get an open work item when the event requires action. */
    actionUserIds: string[]
}

/**
 * Người nhận = người được chỉ định trực tiếp + người có quyền nghiệp vụ tương ứng, trừ người
 * tự thực hiện thao tác. Trước đây quản trị hệ thống nhận bản sao mọi thông báo dưới dạng
 * "người giám sát" và không bao giờ được giao việc; khi mọi tài khoản đều mang vai trò quản trị
 * thì ai cũng nhận hết, kể cả thông báo về việc chính mình vừa làm, mà không ai có việc cần xử lý.
 * Nay quản trị được đối xử như mọi người: có quyền nghiệp vụ thì nhận và được giao việc.
 */
@Injectable()
export class NotificationRecipientResolver {
    constructor(private readonly prisma: PrismaService) {}

    async resolve(payload: RecipientPayload): Promise<ResolvedNotificationRecipients> {
        const exact = new Set(payload.recipientPermissionCodes ?? [])
        const prefixes = payload.recipientPermissionPrefixes ?? []
        const excluded = new Set((payload.excludeUserIds ?? []).filter(Boolean))
        const recipients = new Set<string>()

        const users = await this.prisma.user.findMany({
            where: { isActive: true },
            select: {
                id: true,
                roleBindings: {
                    where: {
                        startAt: { lte: new Date() },
                        OR: [{ endAt: null }, { endAt: { gte: new Date() } }],
                    },
                    select: {
                        role: {
                            select: {
                                perms: {
                                    select: { permission: { select: { code: true } } },
                                },
                            },
                        },
                    },
                },
            },
        })

        const activeUserIds = new Set(users.map((user) => user.id))
        for (const id of payload.recipientUserIds ?? []) {
            if (id && activeUserIds.has(id)) recipients.add(id)
        }
        if (exact.size || prefixes.length) {
            for (const user of users) {
                const matches = user.roleBindings.some((binding) =>
                    binding.role.perms.some(
                        ({ permission: { code } }) => exact.has(code) || prefixes.some((prefix) => code.startsWith(prefix)),
                    ),
                )
                if (matches) recipients.add(user.id)
            }
        }
        for (const id of excluded) recipients.delete(id)

        const userIds = [...recipients]
        return { userIds, actionUserIds: userIds }
    }
}
