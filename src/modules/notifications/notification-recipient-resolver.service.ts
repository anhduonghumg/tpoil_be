import { Injectable } from '@nestjs/common'
import { PrismaService } from 'src/infra/prisma/prisma.service'

export type RecipientPayload = {
    recipientUserIds?: string[]
    recipientPermissionCodes?: string[]
    recipientPermissionPrefixes?: string[]
    /** Chỉ người nhận có một trong các quyền này mới được giao việc; người còn lại chỉ nhận để biết. Bỏ trống = ai nhận cũng có việc. */
    actionPermissionCodes?: string[]
    excludeUserIds?: string[]
}

export type ResolvedNotificationRecipients = {
    /** Everyone who receives the notification. */
    userIds: string[]
    /** Recipients who get an open work item when the event requires action. */
    actionUserIds: string[]
}

/**
 * Việc thuần của kho: nhập kho, xác nhận/trả lại lệnh xuất. Trưởng phòng vận hành giữ các quyền này
 * để làm thay khi cần, nhưng thông báo và việc chỉ giao cho người làm kho (Quản lý kho, nhân viên kho).
 */
const WAREHOUSE_WORK_PERMISSIONS = new Set(['operations.warehouse.manage', 'sales.delivery.confirm', 'sales.delivery.return'])
/** Người có quyền điều phối tàu là người phụ trách tàu/xe (TP vận hành, quản trị), không phải người làm kho. */
const NON_WAREHOUSE_MARKER = 'operations.charter.manage'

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
        const actionCodes = new Set(payload.actionPermissionCodes ?? [])
        const actionCapable = new Set<string>()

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
        if (exact.size || prefixes.length || actionCodes.size) {
            for (const user of users) {
                const codes = new Set(user.roleBindings.flatMap((binding) => binding.role.perms.map(({ permission }) => permission.code)))
                if ([...actionCodes].some((code) => codes.has(code))) actionCapable.add(user.id)
                if (!exact.size && !prefixes.length) continue
                const matched = [...codes].filter((code) => exact.has(code) || prefixes.some((prefix) => code.startsWith(prefix)))
                if (!matched.length) continue
                // Chỉ khớp qua quyền kho mà lại là người phụ trách tàu/xe: không giao việc kho.
                if (matched.every((code) => WAREHOUSE_WORK_PERMISSIONS.has(code)) && codes.has(NON_WAREHOUSE_MARKER)) continue
                recipients.add(user.id)
            }
        }
        for (const id of excluded) recipients.delete(id)

        const userIds = [...recipients]
        return { userIds, actionUserIds: actionCodes.size ? userIds.filter((id) => actionCapable.has(id)) : userIds }
    }
}
