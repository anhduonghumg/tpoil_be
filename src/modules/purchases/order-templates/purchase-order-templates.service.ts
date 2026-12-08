import { Injectable, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { ListPurchaseOrderTemplatesQueryDto, UpsertPurchaseOrderTemplateDto } from './dto/order-template.dto'
import { ORDER_TEMPLATE_COLUMNS, ORDER_TEMPLATE_PLACEHOLDERS, type OrderTemplateColumn } from './order-template.definitions'

const SELECT = {
    id: true,
    supplierPartyId: true,
    supplierParty: { select: { id: true, code: true, name: true } },
    name: true,
    scope: true,
    isDefault: true,
    active: true,
    title: true,
    bases: true,
    intro: true,
    columns: true,
    clauses: true,
    signLeft: true,
    signRight: true,
    sourceSheet: true,
    note: true,
    updatedAt: true,
} satisfies Prisma.PurchaseOrderTemplateSelect

export type PurchaseOrderTemplateRow = Prisma.PurchaseOrderTemplateGetPayload<{ select: typeof SELECT }>

/** Mẫu đơn đặt hàng theo NCC: danh sách, sửa, chọn mẫu mặc định khi lập đơn. */
@Injectable()
export class PurchaseOrderTemplatesService {
    constructor(private readonly prisma: PrismaService) {}

    meta() {
        return {
            columns: Object.entries(ORDER_TEMPLATE_COLUMNS).map(([key, label]) => ({ key, label })),
            placeholders: Object.entries(ORDER_TEMPLATE_PLACEHOLDERS).map(([key, label]) => ({ key, label })),
        }
    }

    async list(q: ListPurchaseOrderTemplatesQueryDto) {
        const keyword = q.keyword?.trim()
        const items = await this.prisma.purchaseOrderTemplate.findMany({
            where: {
                supplierPartyId: q.unassigned === 'true' ? null : (q.supplierPartyId ?? undefined),
                scope: q.scope ? { in: [q.scope, 'ALL'] } : undefined,
                ...(keyword
                    ? {
                          OR: [
                              { name: { contains: keyword, mode: 'insensitive' } },
                              { title: { contains: keyword, mode: 'insensitive' } },
                              { sourceSheet: { contains: keyword, mode: 'insensitive' } },
                              { supplierParty: { name: { contains: keyword, mode: 'insensitive' } } },
                              { supplierParty: { code: { contains: keyword, mode: 'insensitive' } } },
                          ],
                      }
                    : {}),
            },
            select: SELECT,
            orderBy: [{ supplierParty: { name: 'asc' } }, { isDefault: 'desc' }, { name: 'asc' }],
        })
        return { items }
    }

    async get(id: string) {
        const t = await this.prisma.purchaseOrderTemplate.findUnique({ where: { id }, select: SELECT })
        if (!t) throw new NotFoundException('PURCHASE_ORDER_TEMPLATE_NOT_FOUND')
        return t
    }

    private data(dto: UpsertPurchaseOrderTemplateDto) {
        const lines = (xs: string[]) => xs.map((x) => x.trimEnd()).filter((x) => x.trim())
        return {
            supplierPartyId: dto.supplierPartyId ?? null,
            name: dto.name.trim(),
            scope: dto.scope ?? 'ALL',
            isDefault: !!dto.isDefault,
            active: dto.active ?? true,
            title: dto.title.trim(),
            bases: lines(dto.bases) as Prisma.InputJsonValue,
            intro: dto.intro?.trim() || null,
            columns: dto.columns.map((c) => ({ key: c.key, label: c.label.trim() || ORDER_TEMPLATE_COLUMNS[c.key] })) as Prisma.InputJsonValue,
            clauses: lines(dto.clauses) as Prisma.InputJsonValue,
            signLeft: dto.signLeft.trim(),
            signRight: dto.signRight?.trim() || 'CÔNG TY THIÊN PHÚC',
            note: dto.note?.trim() || null,
        }
    }

    /** Mỗi NCC + phạm vi chỉ một mẫu mặc định. */
    private async clearOtherDefaults(tx: Prisma.TransactionClient, keepId: string, supplierPartyId: string | null, scope: string) {
        if (!supplierPartyId) return
        await tx.purchaseOrderTemplate.updateMany({ where: { id: { not: keepId }, supplierPartyId, scope, isDefault: true }, data: { isDefault: false } })
    }

    async create(dto: UpsertPurchaseOrderTemplateDto) {
        return this.prisma.$transaction(async (tx) => {
            const t = await tx.purchaseOrderTemplate.create({ data: this.data(dto), select: SELECT })
            if (t.isDefault) await this.clearOtherDefaults(tx, t.id, t.supplierPartyId, t.scope)
            return t
        })
    }

    async update(id: string, dto: UpsertPurchaseOrderTemplateDto) {
        await this.get(id)
        return this.prisma.$transaction(async (tx) => {
            const t = await tx.purchaseOrderTemplate.update({ where: { id }, data: this.data(dto), select: SELECT })
            if (t.isDefault) await this.clearOtherDefaults(tx, t.id, t.supplierPartyId, t.scope)
            return t
        })
    }

    async remove(id: string) {
        await this.get(id)
        await this.prisma.purchaseOrderTemplate.delete({ where: { id } })
        return { ok: true }
    }

    /** Các mẫu dùng được cho NCC (mặc định đứng đầu). */
    async forSupplier(supplierPartyId: string, scope: 'TERM' | 'COMMERCIAL') {
        const rows = await this.prisma.purchaseOrderTemplate.findMany({
            where: { supplierPartyId, active: true, scope: { in: [scope, 'ALL'] } },
            select: SELECT,
            orderBy: [{ updatedAt: 'desc' }],
        })
        // Ưu tiên: mặc định đúng loại đơn → mặc định dùng chung → còn lại đúng loại → dùng chung.
        const rank = (t: PurchaseOrderTemplateRow) => (t.isDefault ? 0 : 2) + (t.scope === scope ? 0 : 1)
        return rows.sort((a, b) => rank(a) - rank(b))
    }

    /** Dạng dùng để điền (mảng chuỗi / cột đã ép kiểu). */
    static shape(t: PurchaseOrderTemplateRow) {
        return {
            id: t.id,
            name: t.name,
            title: t.title,
            bases: (t.bases as string[]) ?? [],
            intro: t.intro,
            columns: (t.columns as OrderTemplateColumn[]) ?? [],
            clauses: (t.clauses as string[]) ?? [],
            signLeft: t.signLeft,
            signRight: t.signRight,
        }
    }
}
