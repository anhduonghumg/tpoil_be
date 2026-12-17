import { BadRequestException, Injectable } from '@nestjs/common'
import { PartyRoleType, Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'

/**
 * Loại thương nhân xăng dầu (TNPP, TNDM, TNDL, MBTTBB...) là DỮ LIỆU trong danh mục MerchantType, không phải danh
 * sách cố định: mỗi loại nói mình được bán cho họ (canSell) và/hoặc mua của họ (canBuy). Đối tác gắn loại theo kỳ
 * hiệu lực bằng dòng PartyRole role = MERCHANT + merchantTypeId. Ra ngoài API, loại vẫn đi bằng MÃ (VD 'TNPP').
 */
export type MerchantRole = string
export type TradeDirection = 'SELL' | 'BUY'
type Db = Prisma.TransactionClient | PrismaService
type MerchantTypeFlags = { canSell: boolean; canBuy: boolean }

/** Dòng PartyRole là loại thương nhân (lọc thêm theo chiều nếu cần). */
export function merchantRoleWhere(direction?: TradeDirection): Prisma.PartyRoleWhereInput {
    return {
        role: PartyRoleType.MERCHANT,
        ...(direction ? { merchantType: direction === 'SELL' ? { canSell: true } : { canBuy: true } } : {}),
    }
}

/** Vai trò CUSTOMER/SUPPLIER mà loại thương nhân sinh ra: bán được → khách hàng, mua được → nhà cung cấp. */
export function derivedRolesOf(type: MerchantTypeFlags | null | undefined): PartyRoleType[] {
    if (!type) return []
    return [...(type.canSell ? [PartyRoleType.CUSTOMER] : []), ...(type.canBuy ? [PartyRoleType.SUPPLIER] : [])]
}

/** Chọn kèm mã loại thương nhân khi đọc vai trò của đối tác. */
export const PARTY_ROLE_SELECT = { role: true, merchantType: { select: { code: true } } } satisfies Prisma.PartyRoleSelect

/** Mã loại thương nhân trong các vai trò đang mở của đối tác; null = không phải thương nhân. */
export function merchantCodeOf(roles: Array<{ role: PartyRoleType; merchantType?: { code: string } | null }>): MerchantRole | null {
    return roles.find((item) => item.role === PartyRoleType.MERCHANT)?.merchantType?.code ?? null
}

export const normalizeMerchantCode = (code: string) => code.trim().toUpperCase()

/**
 * Loại thương nhân của đối tác, có hiệu lực theo thời gian.
 *
 * Dùng chính bảng PartyRole vì nó đã có validFrom/validTo: một đối tác có thể là TNDL
 * một giai đoạn rồi thành TNPP, và chứng từ cũ phải được xét theo phân loại tại thời
 * điểm của chứng từ chứ không phải theo hôm nay.
 */
@Injectable()
export class PartyMerchantService {
    constructor(private readonly prisma: PrismaService) {}

    /** So sánh theo NGÀY vì validFrom/validTo là cột DATE. */
    private startOfDay(at: Date) {
        const day = new Date(at)
        // PostgreSQL DATE được Prisma biểu diễn bằng 00:00:00 UTC. Dùng setHours()
        // sẽ quy đổi qua múi giờ máy chủ (UTC+7 thành 17:00 ngày hôm trước) và bỏ sót
        // các vai trò bắt đầu đúng ngày chứng từ. Luôn chuẩn hóa theo UTC.
        day.setUTCHours(0, 0, 0, 0)
        return day
    }

    activeAtWhere(at: Date): Prisma.PartyRoleWhereInput {
        const day = this.startOfDay(at)
        return {
            validFrom: { lte: day },
            OR: [{ validTo: null }, { validTo: { gte: day } }],
        }
    }

    /** Loại trong danh mục theo mã (không phân biệt hoa thường). `forAssign`: chặn loại đã ngưng dùng. */
    async typeByCode(code: string, db: Db = this.prisma, forAssign = false) {
        const type = await db.merchantType.findUnique({ where: { code: normalizeMerchantCode(code) } })
        if (!type) throw new BadRequestException(`Loại thương nhân "${code}" không có trong danh mục.`)
        if (forAssign && !type.isActive) throw new BadRequestException(`Loại thương nhân ${type.code} đã ngưng dùng, chọn loại khác.`)
        return type
    }

    /** Loại thương nhân (kèm chiều bán/mua) của một đối tác tại một thời điểm; null nếu không phải thương nhân. */
    async merchantTypeAt(partyId: string, at: Date = new Date(), db: Db = this.prisma) {
        const row = await db.partyRole.findFirst({
            where: { partyId, ...merchantRoleWhere(), ...this.activeAtWhere(at) },
            orderBy: { validFrom: 'desc' },
            select: { merchantType: { select: { code: true, name: true, canSell: true, canBuy: true } } },
        })
        return row?.merchantType ?? null
    }

    /** Mã loại thương nhân của một đối tác tại một thời điểm; null nếu không phải thương nhân. */
    async merchantRoleAt(partyId: string, at: Date = new Date(), db: Db = this.prisma): Promise<MerchantRole | null> {
        return (await this.merchantTypeAt(partyId, at, db))?.code ?? null
    }

    /** Điều kiện lọc đối tác bán được / mua được tại một thời điểm. */
    tradableWhere(direction: TradeDirection, at: Date = new Date()): Prisma.PartyWhereInput {
        return { roles: { some: { ...merchantRoleWhere(direction), ...this.activeAtWhere(at) } } }
    }

    /**
     * Chặn đặt sai chiều: không bán cho loại chỉ-mua (VD thương nhân đầu mối), không mua của loại chỉ-bán
     * (VD thương nhân đại lý). Xét theo phân loại tại ngày chứng từ.
     */
    async assertCanTrade(partyId: string, direction: TradeDirection, at: Date, db: Db = this.prisma) {
        // A draft document may have been entered with an earlier date before
        // the counterparty was classified. If there is no historical role at
        // that date, use the currently selected classification; once a
        // historical classification exists, it remains authoritative.
        const type = (await this.merchantTypeAt(partyId, at, db)) ?? (await this.merchantTypeAt(partyId, new Date(), db))
        if (type && (direction === 'SELL' ? type.canSell : type.canBuy)) return type.code

        const [party, allowed] = await Promise.all([
            db.party.findUnique({ where: { id: partyId }, select: { name: true } }),
            db.merchantType.findMany({
                where: direction === 'SELL' ? { canSell: true, isActive: true } : { canBuy: true, isActive: true },
                orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
                select: { name: true },
            }),
        ])
        const verb = direction === 'SELL' ? 'bán cho' : 'mua của'
        const allowedText = allowed.map((item) => item.name).join(' hoặc ') || 'loại thương nhân phù hợp'
        throw new BadRequestException({
            code: direction === 'SELL' ? 'PARTY_NOT_SELLABLE' : 'PARTY_NOT_PURCHASABLE',
            message: type
                ? `Không ${verb} ${party?.name ?? 'đối tác này'} được: họ là ${type.name}, chỉ ${allowedText} mới hợp lệ.`
                : `${party?.name ?? 'Đối tác này'} chưa được phân loại thương nhân xăng dầu — phải là ${allowedText} mới ${verb} được.`,
            detail: { partyId, merchantRole: type?.code ?? null },
        })
    }

    /**
     * Đặt loại thương nhân (theo mã) từ một ngày. Đóng kỳ của loại cũ và của các vai trò suy ra
     * không còn đúng, rồi mở kỳ mới — nhờ vậy lịch sử đọc lại được. Đổi loại ngay trong ngày kỳ cũ
     * bắt đầu thì sửa luôn kỳ đó (là sửa nhầm, không phải một kỳ mới).
     */
    async setMerchantRole(partyId: string, code: MerchantRole | null, effectiveFrom: Date, db: Db = this.prisma) {
        const day = this.startOfDay(effectiveFrom)
        const next = code ? await this.typeByCode(code, db, true) : null
        const current = await db.partyRole.findMany({
            where: { partyId, validTo: null },
            select: { id: true, role: true, validFrom: true, merchantTypeId: true, merchantType: { select: { canSell: true, canBuy: true } } },
        })
        const previous = current.find((row) => row.role === PartyRoleType.MERCHANT) ?? null

        // CUSTOMER/SUPPLIER chỉ thuộc quyền quản của hệ thống khi chúng ĐƯỢC SUY RA từ
        // loại thương nhân trước đó. Đối tác dịch vụ (vận tải, giám định...) được tick
        // tay hai vai trò này mà không thuộc loại thương nhân nào — đụng vào là cắt mất
        // quan hệ đang có của họ.
        const derivedBefore = derivedRolesOf(previous?.merchantType)
        const nextDerived = derivedRolesOf(next)
        const closeBefore = (row: { id: string; validFrom: Date }) => {
            // Kỳ mới bắt đầu từ `day` nên kỳ cũ đóng ngay trước đó.
            const validTo = new Date(day)
            validTo.setUTCDate(validTo.getUTCDate() - 1)
            return db.partyRole.update({ where: { id: row.id }, data: { validTo: validTo < row.validFrom ? row.validFrom : validTo } })
        }

        let merchantDone = false
        if (previous) {
            if (next && previous.merchantTypeId === next.id) merchantDone = true
            else if (next && previous.validFrom.getTime() === day.getTime()) {
                await db.partyRole.update({ where: { id: previous.id }, data: { merchantTypeId: next.id } })
                merchantDone = true
            } else await closeBefore(previous)
        }
        for (const existing of current) {
            if (!derivedBefore.includes(existing.role) || nextDerived.includes(existing.role)) continue
            await closeBefore(existing)
        }

        const stillOpen = new Set(current.filter((row) => nextDerived.includes(row.role)).map((row) => row.role))
        for (const wanted of nextDerived) {
            if (stillOpen.has(wanted)) continue
            await db.partyRole.upsert({
                where: { partyId_role_validFrom: { partyId, role: wanted, validFrom: day } },
                create: { partyId, role: wanted, validFrom: day },
                update: { validTo: null },
            })
        }
        if (next && !merchantDone) {
            await db.partyRole.upsert({
                where: { partyId_role_validFrom: { partyId, role: PartyRoleType.MERCHANT, validFrom: day } },
                create: { partyId, role: PartyRoleType.MERCHANT, merchantTypeId: next.id, validFrom: day },
                update: { validTo: null, merchantTypeId: next.id },
            })
        }
    }

    /** Lịch sử phân loại: loại nào áp dụng từ khi nào đến khi nào. */
    async merchantHistory(partyId: string) {
        const rows = await this.prisma.partyRole.findMany({
            where: { partyId, ...merchantRoleWhere() },
            orderBy: { validFrom: 'desc' },
            select: { id: true, validFrom: true, validTo: true, note: true, merchantType: { select: { code: true, name: true } } },
        })
        const today = this.startOfDay(new Date())
        return rows.map(({ merchantType, ...row }) => ({
            ...row,
            role: merchantType?.code ?? null,
            label: merchantType?.name ?? null,
            isCurrent: row.validFrom <= today && (row.validTo == null || row.validTo >= today),
        }))
    }
}
