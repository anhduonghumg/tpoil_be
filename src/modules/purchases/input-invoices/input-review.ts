import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    Get,
    Param,
    ParseUUIDPipe,
    Post,
    Query,
    Req,
    UseGuards,
} from '@nestjs/common'
import { IsBoolean, IsInt, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { check, type Caller } from './input-drafts'
import { aliases, itemKey, normalized, units } from './input-matching'
import { lockSource, usable } from './input-source'
import { tax, type Row } from './misa-input'
import { monthly, reviewHash } from './input-month'

class Version {
    @IsString() version!: string
}
class Mapping extends Version {
    @IsInt() @Min(0) line!: number
    @IsOptional() @IsUUID() productId?: string
    @IsOptional() @IsUUID() previous?: string
}
class Note extends Version {
    @IsBoolean() reviewed!: boolean
    @IsString() @MaxLength(500) note!: string
    @IsOptional() @IsUUID() last?: string
}
function verify(updatedAt: Date, version: string) {
    if (updatedAt.toISOString() !== version) throw new ConflictException('Hóa đơn đã thay đổi. Mở lại để kiểm tra.')
}
function mapAllowed(inv: Awaited<ReturnType<typeof lockSource>>) {
    return inv.connection.active && usable(inv) && /^\d{10}(\d{3})?$/.test(tax(inv.sellerTax))
}
@Controller('input-invoices/review')
@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.purchases.inputView, PERMISSIONS.purchases.inputSync)
export class InputReviewController {
    constructor(private db: PrismaService) {}
    @Get('month/:connection')
    report(
        @Req() req: Caller,
        @Param('connection', ParseUUIDPipe) id: string,
        @Query('month') month: string,
        @Query('group') group: string,
        @Query('page') page: string,
    ) {
        check(req)
        return monthly(this.db, id, month, group, Number(page || 1))
    }
    @Get(':id')
    async detail(@Req() req: Caller, @Param('id', ParseUUIDPipe) id: string) {
        check(req)
        const inv = await this.db.inputInvoice.findUniqueOrThrow({
            where: { id },
            include: {
                connection: {
                    select: {
                        environment: true,
                        active: true,
                        taxCode: true,
                        legalEntityId: true,
                        entity: { select: { party: { select: { taxCode: true } } } },
                    },
                },
                reviews: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20 },
            },
        })
        const row = inv.payload as Row
        const refs = row.InvoiceRelateds ?? row.InvConnect?.InvoiceRelateds
        const related: Row[] = Array.isArray(refs) ? refs.filter((r) => r && typeof r === 'object') : []
        const sellerTax = tax(inv.sellerTax)
        const ids = related.map((x) => String(x.InvoiceId ?? '')).filter(Boolean)
        const matched =
            ids.length && sellerTax
                ? await this.db.inputInvoice.findMany({
                      where: { connectionId: inv.connectionId, externalId: { in: ids }, id: { not: id } },
                      select: { id: true, externalId: true, sellerTax: true },
                  })
                : []
        const mappings = mapAllowed(inv) ? await aliases(this.db, inv.connection.legalEntityId, sellerTax, true) : new Map<string, string>()
        const items: Row[] = Array.isArray(row.Items) && mapAllowed(inv) ? row.Items : []
        const lines = items.flatMap((x, line) => {
            const unit = units[normalized(x?.UnitName)]
            if (!unit || !normalized(x?.ItemName)) return []
            return [{ line, unit, name: x.ItemName as string, productId: mappings.get(itemKey(x.ItemName, x.UnitName)) }]
        })
        const products = lines.length
            ? await this.db.product.findMany({
                  where: { status: 'ACTIVE' },
                  select: { id: true, name: true, code: true, uom: true },
                  orderBy: { name: 'asc' },
              })
            : []
        const hash = reviewHash(inv)
        return {
            version: inv.updatedAt,
            lines,
            products,
            history: inv.reviews.map(({ id, actor, note, createdAt, reviewed, fingerprint }) => ({
                id,
                actor,
                note,
                createdAt,
                reviewed,
                current: hash === fingerprint,
            })),
            related: related.map((r) => ({
                label: [r.Series, r.InvoiceNo].filter(Boolean).join(' / ') || 'Hóa đơn liên quan',
                id: matched.find((m) => m.externalId === String(r.InvoiceId) && tax(m.sellerTax) === sellerTax)?.id,
            })),
        }
    }
    @Post(':id/alias')
    save(@Req() req: Caller, @Param('id', ParseUUIDPipe) id: string, @Body() dto: Mapping) {
        const updatedBy = check(req, true)
        return this.db.$transaction(async (tx) => {
            const inv = await lockSource(tx, id)
            verify(inv.updatedAt, dto.version)
            const items = (inv.payload as Row).Items
            const item = Array.isArray(items) ? items[dto.line] : null
            const itemName = normalized(item?.ItemName),
                unit = units[normalized(item?.UnitName)]
            if (!mapAllowed(inv) || !itemName || !unit) throw new BadRequestException('Kiểm tra trạng thái, mã số thuế và đơn vị hàng.')
            const key = { legalEntityId: inv.connection.legalEntityId, sellerTax: tax(inv.sellerTax), itemName, unit }
            const conflict = new ConflictException('Quy tắc đã thay đổi. Tải lại trước khi sửa.')
            if (
                dto.productId &&
                !(await tx.product.findFirst({
                    where: { id: dto.productId, status: 'ACTIVE', uom: unit as import('@prisma/client').QtyUom },
                    select: { id: true },
                }))
            )
                throw new BadRequestException('Hàng không hoạt động hoặc sai đơn vị.')
            if (dto.previous) {
                const where = { ...key, productId: dto.previous }
                const result = dto.productId
                    ? await tx.inputProductAlias.updateMany({ where, data: { productId: dto.productId, updatedBy } })
                    : await tx.inputProductAlias.deleteMany({ where })
                if (!result.count) throw conflict
            } else if (dto.productId) {
                const result = await tx.inputProductAlias.createMany({
                    data: [{ ...key, productId: dto.productId, updatedBy }],
                    skipDuplicates: true,
                })
                if (!result.count) throw conflict
            } else throw new BadRequestException('Chọn mặt hàng.')
            return { saved: true }
        })
    }
    @Post(':id/note')
    note(@Req() req: Caller, @Param('id', ParseUUIDPipe) id: string, @Body() dto: Note) {
        const actor = check(req, true)
        const note = dto.note.trim()
        if (!note) throw new BadRequestException('Nhập nội dung rà soát.')
        return this.db.$transaction(async (tx) => {
            const inv = await lockSource(tx, id)
            verify(inv.updatedAt, dto.version)
            const last = await tx.inputInvoiceReview.findFirst({ where: { inputId: id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
            if (last?.id !== (dto.last ?? undefined)) throw new ConflictException('Đã có ghi chú mới. Tải lại trước khi lưu.')
            return tx.inputInvoiceReview.create({
                data: { actor, inputId: id, note, reviewed: dto.reviewed, fingerprint: reviewHash(inv) },
                select: { id: true },
            })
        })
    }
}
