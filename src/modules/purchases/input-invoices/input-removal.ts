import { BadRequestException, Body, ConflictException, Controller, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common'
import { Prisma, type InvoiceEnvironment } from '@prisma/client'
import { ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray, IsIn, IsOptional, IsString, IsUUID, Matches } from 'class-validator'
import { createHash } from 'node:crypto'
import { recordAudit } from 'src/audit/audit-record'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import type { Caller } from './input-drafts'
import { invoiceKey } from './input-month'
import { checkDates } from './misa-input'

class Scope {
    @IsIn(['TEST', 'PRODUCTION']) environment!: InvoiceEnvironment
    @IsIn(['selected', 'period', 'all']) mode!: 'selected' | 'period' | 'all'
    @IsOptional() @IsArray() @ArrayNotEmpty() @ArrayUnique() @ArrayMaxSize(100) @IsUUID('all', { each: true }) ids?: string[]
    @IsOptional() @IsString() from?: string
    @IsOptional() @IsString() to?: string
}
class Confirm extends Scope {
    @Matches(/^[a-f0-9]{64}$/) digest!: string
}
export function selection(connectionId: string, s: Scope): Prisma.InputInvoiceWhereInput {
    if (s.mode === 'selected' && s.ids?.length && !s.from && !s.to) return { connectionId, id: { in: s.ids } }
    if (s.mode === 'period' && !s.ids && s.from && s.to) {
        checkDates(s.from, s.to)
        return { connectionId, issued: { gte: new Date(s.from), lte: new Date(s.to) } }
    }
    if (s.mode === 'all' && !s.ids && !s.from && !s.to) return { connectionId }
    throw new BadRequestException('Chọn lại phạm vi xóa.')
}

// Also preserve manual purchase documents that predate the explicit draft link.
async function manualKeys(tx: Prisma.TransactionClient, legalEntityId: string) {
    const keys = new Set<string>()
    const commercial = await tx.supplierInvoice.findMany({
        where: { legalEntityId },
        select: { invoiceSymbol: true, invoiceNo: true, supplier: { select: { taxCode: true } } },
    })
    const terms = await tx.purchaseTermSupplierInvoice.findMany({
        where: { purchaseOrder: { legalEntityId }, invoiceNo: { not: null } },
        select: { invoiceSymbol: true, invoiceNo: true, purchaseOrder: { select: { supplier: { select: { taxCode: true } } } } },
    })
    for (const x of [...commercial, ...terms]) {
        const supplier = 'supplier' in x ? x.supplier : x.purchaseOrder.supplier
        const key = invoiceKey(supplier.taxCode, x.invoiceSymbol, x.invoiceNo)
        if (key) keys.add(key)
    }
    return keys
}
const stale = () => new ConflictException('Dữ liệu đã thay đổi. Xem lại trước khi xóa.')
async function plan(tx: Prisma.TransactionClient, connectionId: string, s: Scope, actor: string) {
    const where = selection(connectionId, s)
    const c = await tx.inputInvoiceConnection.findUniqueOrThrow({
        where: { id: connectionId },
        select: { active: true, environment: true, legalEntityId: true, name: true, taxCode: true, updatedAt: true },
    })
    if (!c.active || s.environment !== c.environment) throw stale()
    if (await tx.inputInvoiceRun.count({ where: { connectionId, state: { in: ['QUEUED', 'RUNNING'] } } }))
        throw new ConflictException('Đợi đồng bộ kết thúc trước khi xóa.')
    const rows = await tx.inputInvoice.findMany({
        where,
        orderBy: { id: 'asc' },
        select: {
            id: true,
            updatedAt: true,
            invoiceNo: true,
            series: true,
            sellerTax: true,
            draft: { select: { inputId: true } },
            _count: { select: { reviews: true } },
        },
    })
    if (s.mode === 'selected' && rows.length !== s.ids?.length) throw stale()
    const manual = c.environment === 'PRODUCTION' && rows.length ? await manualKeys(tx, c.legalEntityId) : new Set<string>()
    const eligible = rows.filter((x) => !x.draft && !manual.has(invoiceKey(x.sellerTax, x.series, x.invoiceNo) ?? ''))
    const ids = eligible.map((x) => x.id)
    const digest = createHash('sha256')
        .update(JSON.stringify([actor, c, where, rows, ids]))
        .digest('hex')
    const preview = {
        digest,
        count: ids.length,
        protected: rows.length - ids.length,
        notes: eligible.reduce((n, x) => n + x._count.reviews, 0),
    }
    return { ids, preview, c }
}
@Controller('input-invoices/:connectionId/removal')
@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.system.rbacAdmin)
export class InputRemovalController {
    constructor(private db: PrismaService) {}
    @Post('preview')
    preview(@Req() req: Caller, @Param('connectionId', ParseUUIDPipe) id: string, @Body() scope: Scope) {
        return this.db.$transaction(async (tx) => (await plan(tx, id, scope, req.session.auth.userId)).preview, {
            isolationLevel: 'RepeatableRead',
            timeout: 30000,
        })
    }
    @Post('confirm')
    async confirm(@Req() req: Caller, @Param('connectionId', ParseUUIDPipe) id: string, @Body() scope: Confirm) {
        const actorId = req.session.auth.userId
        try {
            return await this.db.$transaction(
                async (tx) => {
                    await tx.$queryRaw`SELECT "id" FROM "InputInvoiceConnection" WHERE "id"=${id}::uuid FOR UPDATE`
                    const { ids, preview, c } = await plan(tx, id, scope, actorId)
                    if (!ids.length || scope.digest !== preview.digest) throw stale()
                    for (let start = 0; start < ids.length; start += 1000) {
                        const batch = ids.slice(start, start + 1000)
                        await tx.inputInvoiceReview.deleteMany({ where: { inputId: { in: batch } } })
                        const deleted = await tx.inputInvoice.deleteMany({ where: { connectionId: id, id: { in: batch }, draft: null } })
                        if (deleted.count !== batch.length) throw stale()
                    }
                    await recordAudit(tx, {
                        entityType: 'INPUT_INVOICE',
                        action: 'DELETE',
                        entityId: id,
                        entityName: c.name,
                        entityCode: c.taxCode,
                        actorId,
                        summary:
                            'Xóa ' + ids.length + ' hóa đơn đầu vào trên TPOIL · ' + (c.environment === 'TEST' ? 'Thử nghiệm' : 'Thật'),
                        detail: {
                            environment: c.environment,
                            mode: scope.mode,
                            from: scope.from ?? null,
                            to: scope.to ?? null,
                            notes: preview.notes,
                            ids,
                        },
                    })
                    return { deleted: ids.length, protected: preview.protected }
                },
                { isolationLevel: 'Serializable', timeout: 30000 },
            )
        } catch (e) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && ['P2034', 'P2003'].includes(e.code)) throw stale()
            throw e
        }
    }
}
