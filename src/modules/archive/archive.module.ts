import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    ForbiddenException,
    Get,
    Module,
    Param,
    ParseUUIDPipe,
    Post,
    Query,
    Req,
    UseGuards,
} from '@nestjs/common'
import type { Request } from 'express'
import { Prisma } from '@prisma/client'
import { PrismaService } from '../../infra/prisma/prisma.service'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { PermissionsGuard } from '../../common/auth/permissions.guard'
import { RequirePermissions } from '../../common/auth/permissions.decorator'
import { PERMISSIONS } from '../../common/auth/permissions.constant'
import { clean, uuid, validateRecord, checkParent } from './validation'

const { view, manage } = PERMISSIONS.archive
const sourcePermissions = new Map([
    ['contract', 'contracts.view'],
    ['sale', 'sales.view'],
    ['purchase', 'purchases.view'],
    ['term', 'purchases.view'],
])

function authorize(req: Request, source: string) {
    const permission = sourcePermissions.get(source)
    const granted = (req.session as any).auth.permissions as string[]
    if (!permission || !(granted.includes(permission) || granted.includes('system.rbac.admin')))
        throw new ForbiddenException('Không có quyền xem nghiệp vụ này')
}

@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(view, manage)
@Controller('archive')
class ArchiveController {
    constructor(private db: PrismaService) {}
    @Get()
    async overview() {
        const [places, records, departments] = await this.db.$transaction(
            [
                this.db.archivePlace.findMany({ orderBy: { label: 'asc' } }),
                this.db.archiveRecord.findMany({
                    include: { links: true },
                    orderBy: { position: 'asc' },
                }),
                this.db.department.findMany({ select: { name: true }, orderBy: { name: 'asc' } }),
            ],
            { isolationLevel: 'RepeatableRead' },
        )
        return { places, records, departments: departments.map((x) => x.name) }
    }

    @Get('location/:source/:id')
    async location(@Param('source') source: string, @Param('id', ParseUUIDPipe) sourceId: string) {
        const link = await this.db.archiveLink.findUnique({
            where: { source_sourceId: { source, sourceId } },
            include: { record: true },
        })
        if (!link) return null
        const path: string[] = []
        let id: string | null = link.record.placeId
        while (id && path.length < 5) {
            const place: { label: string; parentId: string | null } | null =
                await this.db.archivePlace.findUnique({ where: { id } })
            if (!place) break
            path.unshift(place.label)
            id = place.parentId
        }
        return {
            path: [...path, 'STT ' + link.record.position].join(' → '),
            placeId: link.record.placeId,
        }
    }

    @Get('sources/:source')
    @RequirePermissions(manage)
    async sources(
        @Req() req: Request,
        @Param('source') source: string,
        @Query('q') query: string,
        @Query('id') rawId?: string,
    ) {
        authorize(req, source)
        const id = rawId ? uuid(rawId) : undefined
        const match = { contains: id || clean(query, 120), mode: 'insensitive' as const }
        const party = { OR: [{ name: match }, { code: match }, { taxCode: match }] }
        const fields = { name: true, code: true }
        const take = 60
        if (source === 'contract') {
            const rows = await this.db.contract.findMany({
                where: id
                    ? { id }
                    : { OR: [{ code: match }, { name: match }, { customer: party }] },
                select: {
                    id: true,
                    code: true,
                    name: true,
                    startDate: true,
                    customer: { select: fields },
                },
                take,
                orderBy: { startDate: 'desc' },
            })
            return rows.map((x) => ({
                source,
                id: x.id,
                title: [x.code, x.customer?.name || x.name].join(' · '),
                year: x.startDate.getUTCFullYear(),
            }))
        }
        const select = { id: true, orderNo: true, orderDate: true }
        if (source === 'sale') {
            const rows = await this.db.salesOrder.findMany({
                where: id ? { id } : { OR: [{ orderNo: match }, { customer: party }] },
                select: { ...select, customer: { select: fields } },
                take,
                orderBy: { orderDate: 'desc' },
            })
            return rows.map((x) => ({
                source,
                id: x.id,
                title: x.orderNo + ' · ' + x.customer.name,
                year: x.orderDate.getUTCFullYear(),
            }))
        }
        const rows = await this.db.purchaseOrder.findMany({
            where: {
                bizType: source === 'term' ? 'TERM' : 'COMMERCIAL',
                id,
                OR: id ? undefined : [{ orderNo: match }, { supplier: party }],
            },
            select: { ...select, supplier: { select: fields } },
            take,
            orderBy: { orderDate: 'desc' },
        })
        return rows.map((x) => ({
            source,
            id: x.id,
            title: [x.orderNo, x.supplier.code, x.supplier.name].join(' · '),
            year: x.orderDate.getUTCFullYear(),
        }))
    }

    private async write<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) {
        try {
            return await this.db.$transaction(fn, {
                timeout: 30000,
                isolationLevel: 'Serializable',
            })
        } catch (e) {
            if (
                e instanceof Prisma.PrismaClientKnownRequestError &&
                ['P2002', 'P2025', 'P2034'].includes(e.code)
            )
                throw new ConflictException(
                    'Trùng vị trí, STT hoặc nghiệp vụ đã lưu. Hãy tải lại để kiểm tra.',
                )
            throw e
        }
    }

    @Post('places')
    @RequirePermissions(manage)
    place(@Body() body: any) {
        return this.write(async (tx) => {
            const label = clean(body?.label, 80)
            const parentId = body.parentId == null ? null : uuid(body.parentId)
            const parent = parentId
                ? await tx.archivePlace.findUniqueOrThrow({ where: { id: parentId } })
                : null
            const kind = checkParent(body.kind, parent?.kind)
            const data = { label, parentId, kind }
            if (!body.id) return tx.archivePlace.create({ data })
            return tx.archivePlace.update({ where: { id: uuid(body.id), kind }, data })
        })
    }

    @Post('records')
    @RequirePermissions(manage)
    save(@Body() body: any, @Req() req: Request) {
        if (!Array.isArray(body?.rows) || !body.rows.length || body.rows.length > 500)
            throw new BadRequestException('Chọn từ 1 đến 500 bộ mỗi lần')
        const rows = body.rows.map(validateRecord) as ReturnType<typeof validateRecord>[]
        return this.write(async (tx) => {
            const places = [...new Set(rows.map((r) => r.data.placeId))]
            if (
                (await tx.archivePlace.count({
                    where: { id: { in: places }, kind: { in: ['book', 'box'] } },
                })) !== places.length
            )
                throw new BadRequestException('Chọn thùng hoặc quyển')
            const links = rows.flatMap((r) => r.links)
            for (const source of new Set(links.map((l) => l.source))) {
                const ids = links.filter((l) => l.source === source).map((l) => l.sourceId)
                const where = { id: { in: ids } }
                authorize(req, source)
                const count =
                    source === 'contract'
                        ? await tx.contract.count({ where })
                        : source === 'sale'
                          ? await tx.salesOrder.count({ where })
                          : await tx.purchaseOrder.count({
                                where: {
                                    ...where,
                                    bizType: source === 'term' ? 'TERM' : 'COMMERCIAL',
                                },
                            })
                if (count !== ids.length)
                    throw new BadRequestException(
                        'Nghiệp vụ không tồn tại hoặc được chọn nhiều lần',
                    )
            }
            for (const { id, data, links, updatedAt } of rows) {
                if (id) {
                    const previous = await tx.archiveLink.findMany({ where: { recordId: id } })
                    for (const link of previous) authorize(req, link.source)
                    await tx.archiveRecord.update({
                        where: { id, updatedAt },
                        data: { ...data, links: { deleteMany: {}, create: links } },
                    })
                } else
                    await tx.archiveRecord.create({ data: { ...data, links: { create: links } } })
            }
            return { count: rows.length }
        })
    }
}
@Module({ controllers: [ArchiveController] })
export class ArchiveModule {}
