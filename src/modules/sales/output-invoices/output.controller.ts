import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    ForbiddenException,
    Get,
    Param,
    ParseUUIDPipe,
    Post,
    Query,
    Req,
    UseGuards,
} from '@nestjs/common'
import { Type } from 'class-transformer'
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min } from 'class-validator'
import { Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { InputSync } from 'src/modules/purchases/input-invoices/input-sync'
import { checkDates, type Row } from 'src/modules/purchases/input-invoices/misa-input'
import { IssuerCheck } from './issuer-check'
import { CQT_STATUS, missingOnCqt, needsReview, rematch, rematchIssuer } from './output-match'

type Caller = { session: { auth: { userId: string; permissions: string[] } } }
const view = PERMISSIONS.sales.invoiceView
/** Ai phát hành hóa đơn hoặc đồng bộ hóa đơn đầu vào thì được bấm đồng bộ đầu ra. */
const syncers = [PERMISSIONS.sales.invoiceIssue, PERMISSIONS.purchases.inputSync]
function canSync(req: Caller) {
    const mine = req.session.auth.permissions
    if (!mine.includes(PERMISSIONS.system.rbacAdmin) && !syncers.some((p) => mine.includes(p)))
        throw new ForbiddenException('Cần quyền phát hành hóa đơn hoặc đồng bộ hóa đơn.')
    return req.session.auth.userId
}

class Period {
    @IsOptional() @IsString() from?: string
    @IsOptional() @IsString() to?: string
}
class Filters extends Period {
    /** Không có kết nối Bot = nguồn Phát hành. */
    @IsOptional() @IsUUID() connectionId?: string
    @IsOptional() @IsString() @Length(0, 120) q?: string
    @IsOptional() @IsIn(['ATTENTION', 'MATCHED', 'MISMATCH', 'ONLY_CQT', 'ALL']) state?: string
    @Type(() => Number) @IsInt() @Min(1) @Max(1000000) page = 1
    @Type(() => Number) @IsInt() @Min(1) @Max(100) size = 25
}
class Review {
    @IsString() hash!: string
    @IsBoolean() reviewed!: boolean
    @IsString() @MaxLength(500) note!: string
}

const linkSelect = {
    id: true,
    invoiceNoInternal: true,
    status: true,
    documentType: true,
    createdById: true,
    customer: { select: { id: true, code: true, name: true } },
    salesOrder: { select: { id: true, orderNo: true } },
    withdrawalRequest: { select: { id: true, requestNo: true } },
} satisfies Prisma.SalesInvoiceSelect

@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(view, ...syncers)
@Controller('output-invoices')
export class OutputController {
    constructor(
        private db: PrismaService,
        private jobs: InputSync,
        private issuer: IssuerCheck,
    ) {}

    /** Nguồn Phát hành: tình trạng lượt đối chiếu gần nhất và số hóa đơn chưa đối chiếu. */
    @Get('issuer/status')
    issuerStatus() {
        return this.issuer.status()
    }

    /** Đối chiếu ngay (hóa đơn chưa có bản) hoặc xem lại theo khoảng ngày hóa đơn. */
    @Post('issuer/check')
    issuerCheck(@Req() req: Caller, @Body() body: Period) {
        return this.issuer.enqueue({ actor: canSync(req), from: body.from, to: body.to })
    }

    /** Khớp lại bản Phát hành với hóa đơn hệ thống, dùng XML đã lưu. */
    @Post('issuer/rematch')
    async issuerRematch(@Req() req: Caller) {
        canSync(req)
        const ids = await this.db.outputInvoice.findMany({ where: { source: 'ISSUER', match: { not: 'MATCHED' } }, select: { id: true } })
        return { count: await rematchIssuer(this.db, ids.map((x) => x.id)) }
    }

    /** Kết nối dùng chung với hóa đơn đầu vào; ở đây chỉ đọc, cấu hình vẫn ở màn đầu vào. */
    @Get('connections')
    connections() {
        return this.db.inputInvoiceConnection.findMany({
            where: { active: true },
            select: {
                id: true,
                name: true,
                environment: true,
                taxCode: true,
                automatic: true,
                fromDate: true,
                lastOutSync: true,
                runs: { where: { direction: 'OUT' }, take: 6, orderBy: { createdAt: 'desc' }, omit: { actor: true } },
            },
            orderBy: { name: 'asc' },
        })
    }

    @Post(':id/sync')
    sync(@Req() req: Caller, @Param('id', ParseUUIDPipe) id: string, @Body() body: Period) {
        const actor = canSync(req)
        if (!!body.from !== !!body.to) throw new BadRequestException('Cần chọn đủ hai ngày.')
        return this.jobs.enqueue(id, actor, body.from && body.to ? { from: body.from, to: body.to } : undefined, 'OUT')
    }

    /** Khớp lại ngay với hóa đơn hệ thống, không gọi MISA (VD sau khi vừa sửa trong hệ thống). */
    @Post(':id/rematch')
    async rematchAll(@Req() req: Caller, @Param('id', ParseUUIDPipe) id: string) {
        canSync(req)
        return { count: await rematch(this.db, id) }
    }

    @Get()
    async list(@Query() f: Filters) {
        if (f.from || f.to) checkDates(f.from ?? '', f.to ?? '')
        const q = f.q?.trim()
        const base: Prisma.OutputInvoiceWhereInput = {
            ...(f.connectionId ? { connectionId: f.connectionId } : { source: 'ISSUER' }),
            search: q ? { contains: q, mode: 'insensitive' } : undefined,
            issued: f.from && f.to ? { gte: new Date(f.from), lte: new Date(f.to) } : undefined,
        }
        const state = f.state ?? 'ATTENTION'
        const where: Prisma.OutputInvoiceWhereInput =
            state === 'ALL' ? base : state === 'ATTENTION' ? { ...base, attention: true } : { ...base, match: state }
        const [items, total, counts, attention] = await this.db.$transaction([
            this.db.outputInvoice.findMany({
                where,
                omit: { payload: true, search: true },
                include: { salesInvoice: { select: linkSelect } },
                orderBy: [{ issued: 'desc' }, { invoiceNo: 'desc' }, { id: 'asc' }],
                skip: (f.page - 1) * f.size,
                take: f.size,
            }),
            this.db.outputInvoice.count({ where }),
            this.db.outputInvoice.groupBy({ by: ['match'], where: base, _count: { _all: true }, orderBy: { match: 'asc' } }),
            this.db.outputInvoice.count({ where: { ...base, attention: true } }),
        ])
        const missing = await this.missingFor(f.connectionId, 1, 0)
        const by = Object.fromEntries(counts.map((x) => [x.match, (x._count as { _all: number })._all]))
        return {
            items: await this.withIssuer(items),
            total,
            counts: {
                attention,
                matched: by.MATCHED ?? 0,
                mismatch: by.MISMATCH ?? 0,
                onlyCqt: by.ONLY_CQT ?? 0,
                missing: missing.total,
            },
        }
    }

    /** Hóa đơn hệ thống đã phát hành nhưng chưa thấy trên CQT. */
    @Get('missing')
    missing(@Query() { connectionId, page, size }: Filters) {
        return this.missingFor(connectionId, page, size)
    }

    /** Bot: chưa thấy trên CQT. Phát hành: hóa đơn đã xuất nhưng chưa tải được XML để đối chiếu. */
    private async missingFor(connectionId: string | undefined, page: number, size: number) {
        if (connectionId) {
            const c = await this.db.inputInvoiceConnection.findUniqueOrThrow({
                where: { id: connectionId },
                select: { environment: true, legalEntityId: true, fromDate: true, lastOutSync: true },
            })
            return missingOnCqt(this.db, c, page, size)
        }
        const where: Prisma.SalesInvoiceWhereInput = { ...(await this.issuer.eligible()), cqt: null }
        const total = await this.db.salesInvoice.count({ where })
        if (!size || !total) return { until: null, items: [], total }
        const items = await this.db.salesInvoice.findMany({
            where,
            select: {
                id: true,
                invoiceNoInternal: true,
                misaInvoiceNo: true,
                misaSerial: true,
                invoiceDate: true,
                buyerName: true,
                grandTotal: true,
                status: true,
                salesOrder: { select: { id: true, orderNo: true } },
                withdrawalRequest: { select: { id: true, requestNo: true } },
            },
            orderBy: [{ invoiceDate: 'desc' }, { id: 'asc' }],
            skip: (page - 1) * size,
            take: size,
        })
        return { until: null, items, total }
    }

    @Get(':id')
    async detail(@Param('id', ParseUUIDPipe) id: string) {
        const {
            payload,
            search: _search,
            ...invoice
        } = await this.db.outputInvoice.findUniqueOrThrow({
            where: { id },
            include: { salesInvoice: { select: linkSelect } },
        })
        const row = payload as Row
        const info: Row = row.InfoND123 && typeof row.InfoND123 === 'object' ? row.InfoND123 : {}
        const fields = (a: unknown, keys: string[]) =>
            Array.isArray(a) ? a.map((r) => Object.fromEntries(keys.map((k) => [k, r?.[k]]))) : []
        const [withIssuer] = await this.withIssuer([invoice])
        return {
            ...withIssuer,
            sourceLabel: invoice.sourceStatus ? CQT_STATUS[invoice.sourceStatus] : null,
            reason: row.InfoChangeInvoice ?? null,
            rejectReason: info.ResonRejectText ?? null,
            items: fields(row.Items, [
                'ItemName',
                'UnitName',
                'Quantity',
                'UnitPrice',
                'VatRate',
                'AmountWithoutVat',
                'VatAmount',
                'Amount',
            ]),
            related: fields(row.InvoiceRelateds ?? info.InvoiceRelateds, ['Series', 'InvoiceNo', 'InvoiceDate', 'Status']),
        }
    }

    /** Ghi chú "đã xem" — hết hiệu lực khi trạng thái hay chỗ lệch thay đổi. */
    @Post(':id/review')
    review(@Req() req: Caller, @Param('id', ParseUUIDPipe) id: string, @Body() dto: Review) {
        const actor = canSync(req)
        const note = dto.note.trim()
        if (!note) throw new BadRequestException('Nhập nội dung rà soát.')
        return this.db.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "OutputInvoice" WHERE "id"=${id}::uuid FOR UPDATE`
            const o = await tx.outputInvoice.findUniqueOrThrow({ where: { id }, select: { hash: true, match: true, status: true } })
            if (o.hash !== dto.hash) throw new ConflictException('Hóa đơn đã thay đổi. Mở lại để kiểm tra.')
            const reviewHash = dto.reviewed ? o.hash : null
            return tx.outputInvoice.update({
                where: { id },
                data: {
                    reviewNote: note,
                    reviewedBy: actor,
                    reviewedAt: new Date(),
                    reviewHash,
                    attention: needsReview(o.match, o.status) && reviewHash !== o.hash,
                },
                select: { id: true, attention: true },
            })
        })
    }

    /** Người xuất: CQT không trả về, lấy từ người lập hóa đơn trong hệ thống; người rà soát cũng đổi ra tên. */
    private async withIssuer<T extends { reviewedBy: string | null; salesInvoice: { createdById: string | null } | null }>(rows: T[]) {
        const ids = [...new Set(rows.flatMap((r) => [r.salesInvoice?.createdById, r.reviewedBy]).filter((x): x is string => !!x))]
        const users = ids.length
            ? await this.db.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, username: true } })
            : []
        const name = (id?: string | null) => {
            const u = users.find((x) => x.id === id)
            return u ? u.name || u.username : null
        }
        return rows.map((r) => ({ ...r, issuer: name(r.salesInvoice?.createdById), reviewer: name(r.reviewedBy) }))
    }
}
