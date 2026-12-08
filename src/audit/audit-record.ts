import { v7 as uuidv7 } from 'uuid'
import { ACTION_ENTITY, AUDIT_ENTITIES, type AuditFieldDef } from './audit-catalog'

/** Một thay đổi đã định dạng sẵn để hiển thị. Trường danh sách dùng added/removed. */
export type AuditChange = { field: string; label: string; from?: string | null; to?: string | null; added?: string[]; removed?: string[] }

export type AuditSource = 'WEB' | 'SYSTEM' | 'IMPORT'

export type AuditRecordInput = {
    entityType: string
    action: string
    entityId?: string | null
    entityCode?: string | null
    entityName?: string | null
    /** Câu tóm tắt; không truyền thì tự dựng từ các thay đổi. */
    summary?: string | null
    actorId?: string | null
    /** Bản ghi trước / sau (object phẳng) — chỉ dùng để tính thay đổi, không lưu nguyên. */
    before?: Record<string, unknown> | null
    after?: Record<string, unknown> | null
    changes?: AuditChange[]
    /** Thông tin thêm của nghiệp vụ (số tiền, lý do…) — lưu vào cột `after`. */
    detail?: Record<string, unknown> | null
    source?: AuditSource
    request?: { method?: string; path?: string; ip?: string; ua?: string; requestId?: string; statusCode?: number }
}

type AuditDb = { auditLog: { create: (args: { data: any }) => Promise<unknown> } }

const MAX_TEXT = 300
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const vnd = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 })
const dateFmt = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' })

const clip = (s: string, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Giá trị → chữ hiển thị. Rỗng trả null (màn hình hiện "—"). */
export function formatAuditValue(def: AuditFieldDef, v: unknown): string | null {
    if (v === null || v === undefined || v === '') return null
    switch (def.type) {
        case 'money':
        case 'number': {
            const n = Number(typeof v === 'object' ? String(v) : v)
            if (!Number.isFinite(n)) return String(v)
            return def.type === 'money' ? `${vnd.format(n)} đ` : vnd.format(n)
        }
        case 'date': {
            const d = v instanceof Date ? v : new Date(String(v))
            return Number.isNaN(d.getTime()) ? String(v) : dateFmt.format(d)
        }
        case 'bool':
            return v === true || v === 'true' ? 'Có' : 'Không'
        case 'enum':
            return def.options?.[String(v)] ?? String(v)
        case 'list':
            return listValues(def, v).join(', ') || null
        default:
            if (typeof v === 'object') return null
            return clip(String(v).trim()) || null
    }
}

/** Số tiền dạng "12.000.000 đ" cho câu tóm tắt. */
export const auditMoney = (v: unknown) => formatAuditValue({ label: '', type: 'money' }, v) ?? '0 đ'

/** Ghép các phần tóm tắt, bỏ phần rỗng: ["12.000.000 đ", "Lý do: …"] → "12.000.000 đ · Lý do: …". */
export const auditLine = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ') || null

function listValues(def: AuditFieldDef, v: unknown): string[] {
    if (!Array.isArray(v)) return []
    return v.map((x) => def.options?.[String(x)] ?? String(x))
}

/** So hai bản ghi theo danh mục trường của đối tượng. before = null là tạo mới, after = null là xóa. */
export function diffAudit(entityType: string, before: Record<string, unknown> | null | undefined, after: Record<string, unknown> | null | undefined): AuditChange[] {
    const fields = AUDIT_ENTITIES[entityType]?.fields ?? {}
    const out: AuditChange[] = []
    for (const [field, def] of Object.entries(fields)) {
        if (def.type === 'list') {
            const a = new Set(before ? listValues(def, before[field]) : [])
            const b = new Set(after ? listValues(def, after[field]) : [])
            const added = [...b].filter((x) => !a.has(x))
            const removed = [...a].filter((x) => !b.has(x))
            if (added.length || removed.length) out.push({ field, label: def.label, added, removed })
            continue
        }
        const from = before ? formatAuditValue(def, before[field]) : null
        const to = after ? formatAuditValue(def, after[field]) : null
        if (from !== to) out.push({ field, label: def.label, from, to })
    }
    return out
}

function describe(c: AuditChange) {
    const head = `${c.label}: `
    if (c.added || c.removed) {
        const parts = [...(c.added ?? []).map((x) => `+${x}`), ...(c.removed ?? []).map((x) => `−${x}`)]
        const shown = parts.slice(0, 3).join(', ')
        return `${head}${shown}${parts.length > 3 ? ` (+${parts.length - 3})` : ''}`
    }
    if (c.from === null || c.from === undefined) return `${head}${c.to ?? '—'}`
    if (c.to === null || c.to === undefined) return `${head}bỏ "${c.from}"`
    return `${head}${c.from} → ${c.to}`
}

/** Một dòng ngắn cho cột "Nội dung": tối đa 2 thay đổi, phần còn lại gộp thành "+N thay đổi". */
export function summarizeAudit(action: string, changes: AuditChange[]): string | null {
    // Tạo mới / xóa: cột Đối tượng đã đủ nói, liệt kê trường chỉ thêm rối (chi tiết vẫn có đủ).
    if (!changes.length || action === 'CREATE' || action === 'DELETE') return null
    const shown = changes.slice(0, 2).map((c) => clip(describe(c), 90))
    const rest = changes.length - shown.length
    return shown.join(' · ') + (rest > 0 ? ` · +${rest} thay đổi` : '')
}

/** Tóm tắt từ dữ liệu nghiệp vụ kiểu cũ: số tiền + lý do (nếu có). */
export function legacyAuditSummary(before: unknown, after: unknown): string | null {
    const b = (before && typeof before === 'object' ? before : {}) as Record<string, unknown>
    const a = (after && typeof after === 'object' ? after : {}) as Record<string, unknown>
    const amount = a.amountVnd ?? a.amount ?? a.totalAmountVnd ?? b.amountVnd ?? b.paidAmountVnd ?? b.totalAmountVnd
    const reason = a.reason ?? a.reversalReason
    return auditLine(amount !== undefined && amount !== null ? auditMoney(amount) : null, typeof reason === 'string' && reason ? `Lý do: ${reason}` : null)
}

/** Chuyển lời gọi kiểu cũ `auditLog.create({ data: { moduleCode, action, entityId, userId, before, after… } })` sang recordAudit. */
export function fromLegacyAudit(args: {
    data: { action: string; entityId?: string | null; userId?: string | null; method?: string; path?: string; statusCode?: number; before?: unknown; after?: unknown; moduleCode?: string }
}): AuditRecordInput {
    const d = args.data
    return {
        entityType: ACTION_ENTITY[d.action] ?? 'BANK_TXN',
        action: d.action,
        entityId: d.entityId ?? null,
        actorId: d.userId ?? null,
        summary: legacyAuditSummary(d.before, d.after),
        detail: { ...(d.before ? { before: d.before } : {}), ...(d.after ? { after: d.after } : {}) },
        request: { method: d.method, path: d.path, statusCode: d.statusCode },
    }
}

/** Ghi một dòng nhật ký. Truyền `tx` để ghi cùng giao dịch với nghiệp vụ (hủy nghiệp vụ thì nhật ký cũng không còn). */
export async function recordAudit(db: AuditDb, input: AuditRecordInput) {
    const def = AUDIT_ENTITIES[input.entityType]
    const ref = input.after ?? input.before ?? null
    const changes = input.changes ?? (input.before || input.after ? diffAudit(input.entityType, input.before, input.after) : [])
    await db.auditLog.create({
        data: {
            id: uuidv7(),
            entityType: input.entityType,
            action: input.action,
            entityId: input.entityId ? String(input.entityId) : null,
            entityCode: input.entityCode ?? (ref && def?.code?.(ref)) ?? null,
            entityName: clip(input.entityName ?? (ref && def?.name?.(ref)) ?? '', 200) || null,
            summary: input.summary ?? summarizeAudit(input.action, changes),
            changes: changes.length ? changes : undefined,
            after: input.detail ?? undefined,
            userId: input.actorId && UUID.test(input.actorId) ? input.actorId : null,
            source: input.source ?? 'WEB',
            moduleCode: input.entityType,
            method: input.request?.method ?? null,
            path: input.request?.path ?? null,
            ip: input.request?.ip ?? null,
            ua: input.request?.ua ? clip(input.request.ua, 400) : null,
            requestId: input.request?.requestId && UUID.test(input.request.requestId) ? input.request.requestId : null,
            statusCode: input.request?.statusCode ?? null,
        },
    })
}
