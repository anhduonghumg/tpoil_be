import { Injectable, NotFoundException } from '@nestjs/common'
import { type AuditLog, Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { ACTION_ENTITY, AUDIT_ACTIONS, AUDIT_ENTITIES, LEGACY_MODULE_ENTITY, SENSITIVE_ACTIONS, actionLabel, entityLabel } from './audit-catalog'
import { type AuditChange, diffAudit, legacyAuditSummary, summarizeAudit } from './audit-record'

export type AuditListQuery = {
    from?: string
    to?: string
    userId?: string
    entityType?: string
    entityId?: string
    action?: string
    sensitive?: boolean
    q?: string
    page?: number
    pageSize?: number
}

const VN = '+07:00'
const dayStart = (d: string) => new Date(`${d}T00:00:00${VN}`)
const nextDay = (d: string) => new Date(dayStart(d).getTime() + 86_400_000)
const isDay = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d)

/** Đọc nhật ký hệ thống cho màn Quản trị: lọc, phân trang ở máy chủ, chữ hiển thị sẵn. */
@Injectable()
export class AuditQueryService {
    constructor(private readonly prisma: PrismaService) {}

    async list(q: AuditListQuery) {
        const page = Math.max(1, Math.floor(q.page ?? 1))
        const pageSize = Math.min(100, Math.max(10, Math.floor(q.pageSize ?? 30)))
        const where = this.where(q)
        const [rows, total] = await Promise.all([
            this.prisma.auditLog.findMany({ where, orderBy: [{ at: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize }),
            this.prisma.auditLog.count({ where }),
        ])
        const users = await this.users(rows.map((r) => r.userId))
        return { items: rows.map((r) => this.row(r, users)), total, page, pageSize }
    }

    async detail(id: string) {
        const r = await this.prisma.auditLog.findUnique({ where: { id } })
        if (!r) throw new NotFoundException('Không tìm thấy dòng nhật ký')
        const users = await this.users([r.userId])
        const base = this.row(r, users)
        return {
            ...base,
            changes: this.changesOf(r, base.entityType),
            legacy: !r.entityType || (r.before === null && r.action === 'UPDATE' && !r.changes),
            technical: { ip: r.ip, ua: r.ua, method: r.method, path: r.path, requestId: r.requestId, source: r.source },
        }
    }

    /** Danh mục cho bộ lọc: đối tượng, hành động, người đã có trong nhật ký. */
    async meta() {
        const ids = await this.prisma.auditLog.findMany({ where: { userId: { not: null } }, distinct: ['userId'], select: { userId: true }, take: 500 })
        const users = await this.users(ids.map((x) => x.userId))
        return {
            entities: Object.entries(AUDIT_ENTITIES).map(([value, d]) => ({ value, label: d.label })),
            actions: Object.entries(AUDIT_ACTIONS)
                .filter(([k]) => k !== 'SKIP')
                .map(([value, a]) => ({ value, label: a.label, tone: a.tone, sensitive: !!a.sensitive })),
            users: [...users.entries()].map(([value, u]) => ({ value, label: u.name, username: u.username })).sort((a, b) => a.label.localeCompare(b.label, 'vi')),
        }
    }

    /** Số thao tác nhạy cảm trong N ngày (ô "Audit cần xem" ở Tổng quan Quản trị). */
    async sensitiveCount(days = 7) {
        return this.prisma.auditLog.count({ where: { action: { in: SENSITIVE_ACTIONS }, error: { equals: Prisma.DbNull }, at: { gte: new Date(Date.now() - days * 86_400_000) } } })
    }

    private where(q: AuditListQuery): Prisma.AuditLogWhereInput {
        const and: Prisma.AuditLogWhereInput[] = [
            // Lỗi nhập liệu ở bản cũ không phải thao tác thật.
            { error: { equals: Prisma.DbNull } },
        ]
        if (isDay(q.from)) and.push({ at: { gte: dayStart(q.from!) } })
        if (isDay(q.to)) and.push({ at: { lt: nextDay(q.to!) } })
        if (q.userId) and.push({ userId: q.userId })
        if (q.entityType) {
            const legacyActions = Object.entries(ACTION_ENTITY)
                .filter(([, e]) => e === q.entityType)
                .map(([a]) => a)
            and.push({ OR: [{ entityType: q.entityType }, ...(legacyActions.length ? [{ entityType: null, action: { in: legacyActions } }] : [])] })
        }
        if (q.entityId) and.push({ entityId: q.entityId })
        if (q.action) and.push({ action: q.action })
        if (q.sensitive) and.push({ action: { in: SENSITIVE_ACTIONS } })
        const kw = q.q?.trim()
        if (kw) {
            and.push({
                OR: [
                    { entityCode: { contains: kw, mode: 'insensitive' } },
                    { entityName: { contains: kw, mode: 'insensitive' } },
                    { summary: { contains: kw, mode: 'insensitive' } },
                ],
            })
        }
        return { AND: and }
    }

    private async users(ids: (string | null)[]) {
        const list = [...new Set(ids.filter((x): x is string => !!x))]
        const rows = list.length
            ? await this.prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, name: true, username: true, employee: { select: { fullName: true } } } })
            : []
        return new Map(rows.map((u) => [u.id, { name: u.employee?.fullName || u.name || u.username, username: u.username }]))
    }

    private entityTypeOf(r: AuditLog) {
        return r.entityType ?? (r.action ? ACTION_ENTITY[r.action] : undefined) ?? (r.moduleCode ? LEGACY_MODULE_ENTITY[r.moduleCode] : undefined) ?? r.moduleCode ?? ''
    }

    private changesOf(r: AuditLog, entityType: string): AuditChange[] {
        if (Array.isArray(r.changes)) return r.changes as unknown as AuditChange[]
        // Bản cũ: chỉ có dữ liệu sau khi lưu (cột trước luôn rỗng do lỗi cũ) — hiện giá trị sau.
        if (r.entityType && (r.action === 'CREATE' || r.action === 'UPDATE') && r.after && typeof r.after === 'object') {
            const after = ((r.after as Record<string, unknown>).data ?? r.after) as Record<string, unknown>
            return diffAudit(entityType, null, after)
        }
        return []
    }

    private row(r: AuditLog, users: Map<string, { name: string; username: string }>) {
        const entityType = this.entityTypeOf(r)
        const action = r.action ?? ''
        const meta = AUDIT_ACTIONS[action]
        const changes = this.changesOf(r, entityType)
        const u = r.userId ? users.get(r.userId) : undefined
        // Bản cũ (sửa / tạo qua interceptor cũ): chưa lưu mã / tên, chưa lưu thay đổi — lấy mã / tên từ dữ liệu sau khi lưu,
        // không dựng tóm tắt "đã đổi" vì không có giá trị trước.
        const legacyCrud = !r.changes && !r.summary && (action === 'CREATE' || action === 'UPDATE' || action === 'DELETE')
        const raw = legacyCrud && r.after && typeof r.after === 'object' ? (((r.after as Record<string, unknown>).data ?? r.after) as Record<string, unknown>) : null
        const def = AUDIT_ENTITIES[entityType]
        return {
            id: r.id,
            at: r.at.toISOString(),
            user: u ? { id: r.userId, name: u.name, username: u.username } : null,
            action,
            actionLabel: actionLabel(action),
            tone: meta?.tone ?? 'update',
            sensitive: !!meta?.sensitive,
            entityType,
            entityLabel: entityLabel(entityType),
            entityId: r.entityId,
            entityCode: r.entityCode ?? (raw && def?.code?.(raw)) ?? null,
            entityName: r.entityName ?? (raw && def?.name?.(raw)) ?? null,
            summary: r.summary ?? (legacyCrud ? null : (summarizeAudit(action, changes) ?? legacyAuditSummary(r.before, r.after))),
            changeCount: changes.length,
            source: r.source ?? 'WEB',
        }
    }
}

