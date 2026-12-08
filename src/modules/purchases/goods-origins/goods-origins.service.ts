import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { ListGoodsOriginsQueryDto, UpsertGoodsOriginDto } from './dto/goods-origin.dto'

/** Danh mục nguồn gốc hàng hóa (Mua hàng): chỉ mã + tên. */
@Injectable()
export class GoodsOriginsService {
    constructor(private readonly prisma: PrismaService) {}

    async list(query: ListGoodsOriginsQueryDto) {
        const page = query.page ?? 1
        const pageSize = query.pageSize ?? 50
        const search = query.search?.trim()
        const where: Prisma.GoodsOriginWhereInput = search
            ? {
                  OR: [
                      { code: { contains: search, mode: 'insensitive' } },
                      { name: { contains: search, mode: 'insensitive' } },
                  ],
              }
            : {}

        const [items, total] = await this.prisma.$transaction([
            this.prisma.goodsOrigin.findMany({
                where,
                select: { id: true, code: true, name: true },
                orderBy: { code: 'asc' },
                skip: (page - 1) * pageSize,
                take: pageSize,
            }),
            this.prisma.goodsOrigin.count({ where }),
        ])

        return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) }
    }

    async create(dto: UpsertGoodsOriginDto) {
        const data = this.normalize(dto)
        await this.assertCodeFree(data.code)
        return this.prisma.goodsOrigin.create({ data, select: { id: true, code: true, name: true } })
    }

    async update(id: string, dto: UpsertGoodsOriginDto) {
        await this.findOrThrow(id)
        const data = this.normalize(dto)
        await this.assertCodeFree(data.code, id)
        return this.prisma.goodsOrigin.update({ where: { id }, data, select: { id: true, code: true, name: true } })
    }

    async remove(id: string) {
        await this.findOrThrow(id)
        const used = await this.prisma.termPurchaseProfile.count({ where: { goodsOriginId: id } })
        if (used > 0) {
            throw new ConflictException('GOODS_ORIGIN_IN_USE')
        }
        await this.prisma.goodsOrigin.delete({ where: { id } })
        return { id }
    }

    private async findOrThrow(id: string) {
        const found = await this.prisma.goodsOrigin.findUnique({ where: { id }, select: { id: true } })
        if (!found) {
            throw new NotFoundException('GOODS_ORIGIN_NOT_FOUND')
        }
        return found
    }

    private async assertCodeFree(code: string, excludeId?: string) {
        const existing = await this.prisma.goodsOrigin.findFirst({
            where: { code: { equals: code, mode: 'insensitive' }, ...(excludeId ? { id: { not: excludeId } } : {}) },
            select: { id: true },
        })
        if (existing) {
            throw new ConflictException('GOODS_ORIGIN_CODE_EXISTS')
        }
    }

    private normalize(dto: UpsertGoodsOriginDto) {
        const code = dto.code?.trim().toUpperCase()
        const name = dto.name?.trim()
        if (!code) throw new BadRequestException('GOODS_ORIGIN_CODE_REQUIRED')
        if (!name) throw new BadRequestException('GOODS_ORIGIN_NAME_REQUIRED')
        return { code, name }
    }
}
