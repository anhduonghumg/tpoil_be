import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    Delete,
    ForbiddenException,
    Get,
    Injectable,
    Param,
    ParseUUIDPipe,
    Post,
    Query,
    Req,
    UseGuards,
} from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { IsString, IsUUID, MaxLength } from 'class-validator'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import type { AuthSessionData } from 'src/common/auth/auth-session.types'
import { SupplierInvoicesService } from '../supplier-invoices/supplier-invoices.service'
import { aliases, compareOrder, orderSelect } from './input-matching'
import { tax, type Row } from './misa-input'
import { fingerprint, identity, lockSource, usable } from './input-source'

const day = 86400000
const poSelect = {
    ...orderSelect,
    legalEntityId: true,
    supplierCustomerId: true,
    supplier: { select: { taxCode: true } },
    currency: true,
    status: true,
}
type Order = Prisma.PurchaseOrderGetPayload<{ select: typeof poSelect }>
const requireOrder = (po: Order) => {
    if (!['APPROVED', 'IN_PROGRESS', 'COMPLETED'].includes(po.status) || po.currency !== 'VND')
        throw new BadRequestException('Chỉ nhận hóa đơn cho đơn mua VND đã duyệt.')
    const mst = tax(po.supplier.taxCode)
    if (!/^\d{10}(\d{3})?$/.test(mst)) throw new BadRequestException('Kiểm tra MST nhà cung cấp trên đơn mua.')
    return [mst, ...(mst.length === 13 ? [mst.slice(0, 10) + '-' + mst.slice(10)] : [])]
}
class PickOrder {
    @IsUUID() orderId: string
    @IsString() @MaxLength(40) version: string
}
@Injectable()
export class InputDrafts {
    constructor(
        private db: PrismaService,
        private supplier: SupplierInvoicesService,
    ) {}
    async choices(orderId: string, q: string) {
        const po = await this.db.purchaseOrder.findUniqueOrThrow({ where: { id: orderId }, select: poSelect })
        const mst = requireOrder(po)
        const mappings = await aliases(this.db, po.legalEntityId, mst[0])
        const candidates = await this.db.inputInvoice.findMany({
            where: {
                connection: { legalEntityId: po.legalEntityId, environment: 'PRODUCTION', active: true },
                sellerTax: { in: mst },
                currency: 'VND',
                status: 'OTHER',
                draft: null,
                issued: { gte: new Date(Math.floor((+po.orderDate + 7 * 3600000) / day) * day) },
                ...(q ? { search: { contains: q.slice(0, 120), mode: 'insensitive' } } : {}),
            },
            orderBy: [{ issued: 'desc' }, { id: 'asc' }],
            take: 50,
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
            },
        })
        const options = candidates
            .filter(usable)
            .map((inv) => {
                const items = (inv.payload as Row).Items
                const match = Array.isArray(items) && items.length ? compareOrder(po, items as Row[], inv, mappings) : null
                return {
                    id: inv.id,
                    series: inv.series,
                    invoiceNo: inv.invoiceNo,
                    issued: inv.issued,
                    total: inv.total,
                    updatedAt: inv.updatedAt,
                    match,
                }
            })
            .sort((a, b) => Number(!!b.match?.canDraft) - Number(!!a.match?.canDraft))
        return { orderNo: po.orderNo, options }
    }
    async save(id: string, dto: PickOrder, user: string) {
        try {
            return await this.db.$transaction(
                async (tx) => {
                    const inv = await lockSource(tx, id)
                    const po = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: dto.orderId }, select: poSelect })
                    const mst = requireOrder(po)
                    if (
                        !inv.connection.active ||
                        !usable(inv) ||
                        inv.updatedAt.toISOString() !== dto.version ||
                        inv.connection.legalEntityId !== po.legalEntityId ||
                        tax(inv.sellerTax) !== mst[0] ||
                        +po.orderDate >= +inv.issued + 17 * 3600000
                    )
                        throw new BadRequestException('Hóa đơn đã thay đổi hoặc không phù hợp với đơn mua. Tải lại để kiểm tra.')
                    const suppliers = await tx.party.findMany({
                        where: { taxCode: { in: mst }, roles: { some: { role: 'SUPPLIER', validTo: null } } },
                        select: { id: true },
                        take: 2,
                    })
                    if (suppliers.length !== 1 || suppliers[0].id !== po.supplierCustomerId)
                        throw new BadRequestException('Chưa xác định duy nhất nhà cung cấp theo MST.')
                    const key = identity(inv, po.legalEntityId)
                    const existing = await tx.inputInvoiceDraft.findFirst({ where: { OR: [{ inputId: id }, { identityKey: key }] } })
                    if (existing) {
                        if (existing.orderId === po.id && existing.inputId === id && existing.fingerprint === fingerprint(inv))
                            return { id: existing.supplierInvoiceId, orderId: po.id }
                        throw new ConflictException('Hóa đơn đã được sử dụng. Kiểm tra bản nháp trước.')
                    }
                    const no = inv.invoiceNo.trim()
                    const variants = /^\d{1,12}$/.test(no)
                        ? Array.from({ length: 12 }, (_, i) => no.replace(/^0+(?=\d)/, '').padStart(i + 1, '0'))
                        : [no]
                    const ref = { invoiceNo: { in: variants }, invoiceSymbol: { equals: inv.series.trim(), mode: 'insensitive' as const } }
                    const scope = { supplierCustomerId: po.supplierCustomerId, legalEntityId: po.legalEntityId }
                    if (
                        (await tx.supplierInvoice.findFirst({ where: { ...ref, ...scope }, select: { id: true } })) ||
                        (await tx.purchaseTermSupplierInvoice.findFirst({ where: { ...ref, purchaseOrder: scope }, select: { id: true } }))
                    )
                        throw new ConflictException('Đã có hóa đơn cùng số và ký hiệu trong hồ sơ mua hàng.')
                    const items = (inv.payload as Row).Items
                    const match =
                        Array.isArray(items) && items.length
                            ? compareOrder(po, items as Row[], inv, await aliases(tx, po.legalEntityId, mst[0]))
                            : null
                    if (!match?.canDraft)
                        throw new BadRequestException('Dữ liệu chưa khớp hoặc số lượng còn lại đã thay đổi. Đối soát lại từng dòng.')
                    let supplierInvoiceId: string | null = null
                    if (po.bizType === 'COMMERCIAL') {
                        const lines = match.lines.map((item) => {
                            const line = po.lines.find((l) => l.id === item.lineId)!
                            const qty = Number(item.qty)
                            if (
                                !Number.isFinite(qty) ||
                                !new Prisma.Decimal(qty).eq(item.qty) ||
                                new Prisma.Decimal(qty).decimalPlaces() > 6
                            )
                                throw new BadRequestException('Số lượng vượt độ chính xác cho phép.')
                            return {
                                productId: line.productId,
                                purchaseOrderLineId: line.id,
                                supplierLocationId: line.receivingWarehouseId ?? undefined,
                                qty,
                                unitPrice: Number(line.unitPrice),
                                discountAmount: Number(line.discountAmount),
                                taxRate: Number(line.taxRate),
                            }
                        })
                        const draft = await this.supplier.createInTransaction(
                            tx,
                            {
                                purchaseOrderId: po.id,
                                supplierCustomerId: po.supplierCustomerId,
                                invoiceNo: no,
                                invoiceSymbol: inv.series,
                                invoiceTemplate: inv.template,
                                invoiceDate: inv.issued.toISOString(),
                                lines,
                            },
                            true,
                        )
                        if (!draft.totalAmount.eq(inv.total) || draft.legalEntityId !== po.legalEntityId)
                            throw new BadRequestException('Tổng tiền sau tính lại hoặc pháp nhân khác hóa đơn MISA.')
                        supplierInvoiceId = draft.id
                    }
                    await tx.inputInvoiceDraft.create({
                        data: {
                            inputId: id,
                            orderId: po.id,
                            identityKey: key,
                            supplierInvoiceId,
                            createdBy: user,
                            fingerprint: fingerprint(inv),
                            snapshot: {
                                invoiceNo: no,
                                series: inv.series,
                                issued: inv.issued.toISOString(),
                                net: String(inv.net),
                                vat: String(inv.vat),
                                total: String(inv.total),
                                lines: match.lines,
                            },
                        },
                    })
                    return { id: supplierInvoiceId, orderId: po.id }
                },
                { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 },
            )
        } catch (e) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2034'].includes(e.code))
                throw new ConflictException('Dữ liệu vừa được cập nhật. Tải lại để tránh tạo trùng.')
            throw e
        }
    }
    async pending(orderId: string) {
        const rows = await this.db.inputInvoiceDraft.findMany({
            where: { orderId, supplierInvoiceId: null },
            include: { input: true },
            orderBy: { createdAt: 'desc' },
        })
        return rows.map((r) => ({ id: r.inputId, snapshot: r.snapshot, changed: r.fingerprint !== fingerprint(r.input) }))
    }
    async unlink(id: string, orderId: string) {
        const result = await this.db.inputInvoiceDraft.deleteMany({
            where: { inputId: id, orderId, supplierInvoiceId: null, order: { bizType: 'TERM' } },
        })
        if (!result.count) throw new ConflictException('Không tìm thấy bản chờ TERM.')
        return { removed: true }
    }
}

export type Caller = { session: { auth: AuthSessionData } }
export function check(req: Caller, write = false) {
    const p = req.session.auth.permissions
    if (
        !p.includes(PERMISSIONS.system.rbacAdmin) &&
        (!p.includes(PERMISSIONS.purchases.view) || (write && !p.includes(PERMISSIONS.purchases.update)))
    )
        throw new ForbiddenException('Thiếu quyền xem hoặc cập nhật đơn mua.')
    return req.session.auth.userId
}
@Controller('input-invoices')
@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.purchases.inputView, PERMISSIONS.purchases.inputSync)
export class DraftController {
    constructor(private drafts: InputDrafts) {}
    @Get('orders/:orderId/options')
    choices(@Req() req: Caller, @Param('orderId', ParseUUIDPipe) order: string, @Query('q') q?: string) {
        check(req)
        return this.drafts.choices(order, typeof q === 'string' ? q.trim() : '')
    }
    @Get('orders/:orderId/pending')
    pending(@Req() req: Caller, @Param('orderId', ParseUUIDPipe) order: string) {
        check(req)
        return this.drafts.pending(order)
    }
    @Post(':id/draft')
    save(@Req() req: Caller, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PickOrder) {
        return this.drafts.save(id, dto, check(req, true))
    }
    @Delete('orders/:orderId/pending/:id')
    unlink(@Req() req: Caller, @Param('orderId', ParseUUIDPipe) order: string, @Param('id', ParseUUIDPipe) id: string) {
        check(req, true)
        return this.drafts.unlink(id, order)
    }
}
