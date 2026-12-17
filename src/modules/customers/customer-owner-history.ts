import { BadRequestException } from '@nestjs/common'
import { CustomerOwnerRole, Prisma, PrismaClient } from '@prisma/client'

/**
 * Lịch sử người phụ trách khách (kinh doanh, kế toán, chứng từ, pháp chế, người quản lý). Hồ sơ khách chỉ giữ người hiện tại; mỗi lần
 * đổi ghi một dòng có NGÀY ÁP DỤNG, để tra "ai phụ trách khách X vào ngày Y" (VD bộ chứng từ tháng cũ vẫn ra kế toán
 * của tháng đó dù sau này đã bàn giao).
 */

export type OwnerSnapshot = {
    salesOwnerEmpId: string | null
    accountingOwnerEmpId: string | null
    documentOwnerEmpId: string | null
    legalOwnerEmpId: string | null
    managerOwnerEmpId: string | null
}

export const OWNER_FIELDS: Record<CustomerOwnerRole, keyof OwnerSnapshot> = {
    SALES: 'salesOwnerEmpId',
    ACCOUNTING: 'accountingOwnerEmpId',
    DOCUMENT: 'documentOwnerEmpId',
    LEGAL: 'legalOwnerEmpId',
    MANAGER: 'managerOwnerEmpId',
}

export const ownerSnapshotKeys = Object.values(OWNER_FIELDS)

export const OWNER_ROLE_LABEL: Record<CustomerOwnerRole, string> = {
    SALES: 'Kinh doanh',
    ACCOUNTING: 'Kế toán',
    DOCUMENT: 'Chứng từ',
    LEGAL: 'Pháp chế',
    MANAGER: 'Người quản lý',
}

type Db = Pick<PrismaClient | Prisma.TransactionClient, 'customerOwnerChange'>

/** Ngày hôm nay theo giờ VN (kiểu ngày). */
export function vnToday() {
    return new Date(`${new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)}T00:00:00.000Z`)
}

/** Ngày áp dụng người gửi lên (YYYY-MM-DD); trống = hôm nay. Không cho ghi tới ngày tương lai. */
export function ownersEffectiveFrom(value?: string | null): Date {
    if (!value) return vnToday()
    const day = new Date(`${value.slice(0, 10)}T00:00:00.000Z`)
    if (Number.isNaN(day.getTime())) throw new BadRequestException('Ngày áp dụng người phụ trách không hợp lệ.')
    if (day.getTime() > vnToday().getTime()) throw new BadRequestException('Ngày áp dụng người phụ trách không được sau hôm nay.')
    return day
}

/** Ngày áp dụng từng vai trò: ngày riêng của vai trò, không có thì ngày chung, không có nữa thì hôm nay. */
export function ownerEffectiveDates(perRole?: Partial<Record<CustomerOwnerRole, string>> | null, common?: string | null) {
    const out: Partial<Record<CustomerOwnerRole, Date>> = {}
    for (const role of Object.keys(OWNER_FIELDS) as CustomerOwnerRole[]) out[role] = ownersEffectiveFrom(perRole?.[role] ?? common)
    return out
}

/** Ghi các vai trò có đổi người (so `before` với `after`). `before` null = khách mới tạo. */
export async function recordOwnerChanges(
    db: Db,
    input: {
        partyId: string
        before: OwnerSnapshot | null
        after: OwnerSnapshot
        /** Một ngày cho mọi vai trò, hoặc ngày riêng từng vai trò (thiếu vai trò nào thì hôm nay). */
        effectiveFrom: Date | Partial<Record<CustomerOwnerRole, Date>>
        source: 'CREATE' | 'EDIT' | 'IMPORT'
        changedById?: string | null
    },
) {
    const rows: Prisma.CustomerOwnerChangeCreateManyInput[] = []
    for (const role of Object.keys(OWNER_FIELDS) as CustomerOwnerRole[]) {
        const field = OWNER_FIELDS[role]
        const previous = input.before?.[field] ?? null
        const next = input.after[field] ?? null
        if (previous === next || (!input.before && !next)) continue
        rows.push({
            partyId: input.partyId,
            role,
            employeeId: next,
            previousEmployeeId: previous,
            effectiveFrom: input.effectiveFrom instanceof Date ? input.effectiveFrom : (input.effectiveFrom[role] ?? vnToday()),
            source: input.source,
            changedById: input.changedById ?? null,
        })
    }
    if (rows.length) await db.customerOwnerChange.createMany({ data: rows })
    return rows.length
}

/**
 * Như ownersAt nhưng kèm nguồn của dòng quyết định: BACKFILL (mốc ban đầu, chỉ là người hiện tại lúc có tính năng) khác
 * với dòng do người dùng khai (CREATE / EDIT / IMPORT) — dòng khai mới là bằng chứng chắc chắn cho thời điểm đó.
 */
export async function ownersAtDetailed(db: Db, partyId: string, at: Date) {
    const rows = await db.customerOwnerChange.findMany({
        where: { partyId, effectiveFrom: { lte: at }, cancelledAt: null },
        orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }],
        select: { role: true, employeeId: true, source: true },
    })
    const result: Partial<Record<CustomerOwnerRole, { employeeId: string | null; declared: boolean }>> = {}
    for (const row of rows) result[row.role] = { employeeId: row.employeeId, declared: row.source !== 'BACKFILL' }
    return result
}

/**
 * Người phụ trách của nhiều khách tại một ngày: với mỗi vai trò, dòng lịch sử có ngày áp dụng ≤ ngày đó, mới nhất
 * (cùng ngày thì dòng ghi sau thắng). Khách / vai trò chưa có lịch sử không có trong kết quả.
 */
export async function ownersAt(db: Db, partyIds: string[], at: Date): Promise<Map<string, Partial<Record<CustomerOwnerRole, string | null>>>> {
    const result = new Map<string, Partial<Record<CustomerOwnerRole, string | null>>>()
    if (!partyIds.length) return result
    const rows = await db.customerOwnerChange.findMany({
        where: { partyId: { in: partyIds }, effectiveFrom: { lte: at }, cancelledAt: null },
        orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }],
        select: { partyId: true, role: true, employeeId: true },
    })
    for (const row of rows) {
        const owners = result.get(row.partyId) ?? {}
        owners[row.role] = row.employeeId
        result.set(row.partyId, owners)
    }
    return result
}
