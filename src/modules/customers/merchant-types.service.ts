import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { CreateMerchantTypeDto, UpdateMerchantTypeDto } from './dto/merchant-type.dto'
import { normalizeMerchantCode } from './party-merchant.service'

/**
 * Danh mục loại thương nhân xăng dầu. Chiều bán / mua của một loại là căn cứ chặn chứng từ (bán cho ai, mua của ai)
 * và sinh vai trò khách hàng / NCC của đối tác, nên loại đã gắn cho đối tác thì không đổi chiều và không xóa được —
 * chỉ ngưng dùng (đối tác đang thuộc loại đó giữ nguyên, nhưng không chọn loại đó cho đối tác mới).
 */
@Injectable()
export class MerchantTypesService {
    constructor(private readonly prisma: PrismaService) {}

    async list() {
        const [rows, open] = await Promise.all([
            this.prisma.merchantType.findMany({
                orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
                include: { _count: { select: { partyRoles: true } } },
            }),
            this.prisma.partyRole.groupBy({ by: ['merchantTypeId'], where: { merchantTypeId: { not: null }, validTo: null }, _count: { _all: true } }),
        ])
        const openCount = new Map(open.map((item) => [item.merchantTypeId, item._count._all]))
        // partyCount: đối tác đang thuộc loại (kỳ đang mở). usedCount: mọi kỳ, kể cả kỳ cũ — có thì khóa chiều và không xóa.
        return rows.map(({ _count, ...row }) => ({ ...row, partyCount: openCount.get(row.id) ?? 0, usedCount: _count.partyRoles }))
    }

    async create(dto: CreateMerchantTypeDto) {
        const code = normalizeMerchantCode(dto.code)
        if (!/^[A-Z0-9_]{1,20}$/.test(code)) throw new BadRequestException('Mã loại chỉ gồm chữ không dấu, số, gạch dưới; tối đa 20 ký tự.')
        this.assertDirection(dto.canSell, dto.canBuy)
        if (await this.prisma.merchantType.findUnique({ where: { code } })) throw new BadRequestException(`Mã loại ${code} đã có trong danh mục.`)
        return this.prisma.merchantType.create({
            data: {
                code,
                name: dto.name.trim(),
                canSell: dto.canSell,
                canBuy: dto.canBuy,
                isActive: dto.isActive ?? true,
                sortOrder: dto.sortOrder ?? (await this.nextSortOrder()),
                note: dto.note?.trim() || null,
            },
        })
    }

    async update(id: string, dto: UpdateMerchantTypeDto) {
        const type = await this.prisma.merchantType.findUnique({ where: { id } })
        if (!type) throw new NotFoundException('Không tìm thấy loại thương nhân')
        const canSell = dto.canSell ?? type.canSell
        const canBuy = dto.canBuy ?? type.canBuy
        this.assertDirection(canSell, canBuy)
        if ((canSell !== type.canSell || canBuy !== type.canBuy) && (await this.usageCount(id))) {
            throw new BadRequestException(
                `Loại ${type.code} đã gắn cho đối tác nên không đổi được chiều bán / mua (chứng từ cũ đã xét theo chiều này). Hãy tạo loại mới rồi chuyển đối tác sang.`,
            )
        }
        const data: Prisma.MerchantTypeUpdateInput = {
            ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
            canSell,
            canBuy,
            ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
            ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
            ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
        }
        return this.prisma.merchantType.update({ where: { id }, data })
    }

    async remove(id: string) {
        const type = await this.prisma.merchantType.findUnique({ where: { id } })
        if (!type) throw new NotFoundException('Không tìm thấy loại thương nhân')
        if (await this.usageCount(id)) throw new BadRequestException(`Loại ${type.code} đã gắn cho đối tác (kể cả kỳ cũ) nên không xóa được — hãy chuyển sang Ngưng dùng.`)
        return this.prisma.merchantType.delete({ where: { id } })
    }

    private assertDirection(canSell: boolean, canBuy: boolean) {
        if (!canSell && !canBuy) throw new BadRequestException('Loại thương nhân phải được bán cho họ hoặc mua của họ (hoặc cả hai).')
    }

    /** Mọi kỳ (cả kỳ cũ): chứng từ cũ được xét theo loại tại ngày của nó. */
    private usageCount(id: string) {
        return this.prisma.partyRole.count({ where: { merchantTypeId: id } })
    }

    private async nextSortOrder() {
        const last = await this.prisma.merchantType.aggregate({ _max: { sortOrder: true } })
        return (last._max.sortOrder ?? 0) + 10
    }
}
