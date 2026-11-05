import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { MasterStatus, Prisma, SalesOrderKind, SalesOrderStatus, SalesOversellStatus, SalesQuotaPeriod } from '@prisma/client'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { SALES_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import type { SalesActor } from './sales-order-workflow.service'

type Db = Prisma.TransactionClient | PrismaService

/** Ngày giờ Việt Nam (UTC+7): hạn mức "mỗi ngày" tính theo ngày nghiệp vụ, không theo ngày UTC. */
const VN_OFFSET_MS = 7 * 60 * 60 * 1000
function vnDayStart(at: Date) {
    const local = new Date(at.getTime() + VN_OFFSET_MS)
    return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - VN_OFFSET_MS)
}

/** Đơn tính vào hạn mức: đơn lẻ và đơn lô (cả lô) đã duyệt. Mua-bán đối ứng không dùng hàng sẵn có nên không tính. */
const QUOTA_ORDER_KINDS: SalesOrderKind[] = [SalesOrderKind.SINGLE, SalesOrderKind.LOT]
const NOT_COUNTED_STATUSES: SalesOrderStatus[] = [
    SalesOrderStatus.DRAFT,
    SalesOrderStatus.PENDING_REVIEW,
    SalesOrderStatus.REJECTED,
    SalesOrderStatus.CANCELLED,
]

export type SalesQuotaUsage = {
    quotaId: string
    productId: string
    period: SalesQuotaPeriod
    quotaQty: Prisma.Decimal
    usedQty: Prisma.Decimal
    remainingQty: Prisma.Decimal
    windowFrom: Date
    windowTo: Date | null
}

export type SalesQuotaExceeded = {
    productId: string
    productName: string
    period: SalesQuotaPeriod
    quotaQty: string
    usedQty: string
    remainingQty: string
    requestedQty: string
    exceededQty: string
}

/**
 * Hạn mức bán lúc khan hàng. Quản lý Sale khóa lượng bán ra của từng mặt hàng — cả đợt hoặc mỗi
 * ngày. Đơn lẻ và đơn lô tính vào hạn mức lúc được duyệt (đơn lô tính cả lô vì khách đặt cả lô);
 * đơn làm vượt hạn mức chỉ duyệt được khi quản lý Sale đã cho phép vượt.
 */
@Injectable()
export class SalesQuotaService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly events: SalesWorkflowEventsService,
        private readonly notificationOutbox: NotificationOutboxService,
        private readonly inventory: InventoryCoreService,
    ) {}

    private decimal(value: Prisma.Decimal.Value | null | undefined) {
        return new Prisma.Decimal(value ?? 0)
    }

    /** Khoảng thời gian đang tính của một hạn mức tại thời điểm `at`. */
    private window(quota: { period: SalesQuotaPeriod; startsAt: Date; endsAt: Date | null }, at: Date) {
        if (quota.period === SalesQuotaPeriod.DAILY) {
            const dayStart = vnDayStart(at)
            const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000)
            const from = dayStart > quota.startsAt ? dayStart : quota.startsAt
            const to = quota.endsAt && quota.endsAt < dayEnd ? quota.endsAt : dayEnd
            return { from, to }
        }
        return { from: quota.startsAt, to: quota.endsAt }
    }

    private activeWhere(at: Date, productIds?: string[]): Prisma.SalesQuotaWhereInput {
        return {
            closedAt: null,
            startsAt: { lte: at },
            OR: [{ endsAt: null }, { endsAt: { gt: at } }],
            ...(productIds ? { productId: { in: productIds } } : {}),
        }
    }

    private async usedQty(
        db: Db,
        quota: { productId: string; period: SalesQuotaPeriod; startsAt: Date; endsAt: Date | null },
        at: Date,
        excludeOrderId?: string,
    ) {
        const { from, to } = this.window(quota, at)
        const sum = await db.salesOrderLine.aggregate({
            where: {
                productId: quota.productId,
                salesOrder: {
                    kind: { in: QUOTA_ORDER_KINDS },
                    status: { notIn: NOT_COUNTED_STATUSES },
                    approvedAt: { gte: from, ...(to ? { lt: to } : {}) },
                    ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
                },
            },
            _sum: { orderedActualQty: true },
        })
        return this.decimal(sum._sum.orderedActualQty)
    }

    /** Hạn mức đang áp dụng của các mặt hàng, kèm đã bán / còn lại trong khoảng đang tính. */
    async usageFor(db: Db, productIds: string[], at = new Date(), excludeOrderId?: string) {
        const result = new Map<string, SalesQuotaUsage>()
        if (!productIds.length) return result
        const quotas = await db.salesQuota.findMany({ where: this.activeWhere(at, [...new Set(productIds)]) })
        for (const quota of quotas) {
            const used = await this.usedQty(db, quota, at, excludeOrderId)
            const { from, to } = this.window(quota, at)
            result.set(quota.productId, {
                quotaId: quota.id,
                productId: quota.productId,
                period: quota.period,
                quotaQty: quota.quotaQty,
                usedQty: used,
                remainingQty: Prisma.Decimal.max(quota.quotaQty.minus(used), 0),
                windowFrom: from,
                windowTo: to,
            })
        }
        return result
    }

    /** Các mặt hàng của đơn làm vượt hạn mức (đơn lẻ/đơn lô). */
    async exceededForOrder(db: Db, orderId: string, at = new Date()): Promise<SalesQuotaExceeded[]> {
        const order = await db.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            select: {
                kind: true,
                lines: { select: { productId: true, orderedActualQty: true, product: { select: { name: true } } } },
            },
        })
        if (!QUOTA_ORDER_KINDS.includes(order.kind)) return []
        const requested = new Map<string, { qty: Prisma.Decimal; name: string }>()
        for (const line of order.lines) {
            const current = requested.get(line.productId) ?? { qty: new Prisma.Decimal(0), name: line.product.name }
            current.qty = current.qty.plus(line.orderedActualQty)
            requested.set(line.productId, current)
        }
        const usage = await this.usageFor(db, [...requested.keys()], at, orderId)
        const exceeded: SalesQuotaExceeded[] = []
        for (const [productId, { qty, name }] of requested) {
            const quota = usage.get(productId)
            if (!quota) continue
            const over = quota.usedQty.plus(qty).minus(quota.quotaQty)
            if (!over.greaterThan(0)) continue
            exceeded.push({
                productId,
                productName: name,
                period: quota.period,
                quotaQty: quota.quotaQty.toString(),
                usedQty: quota.usedQty.toString(),
                remainingQty: quota.remainingQty.toString(),
                requestedQty: qty.toString(),
                exceededQty: over.toString(),
            })
        }
        return exceeded
    }

    describeExceeded(row: SalesQuotaExceeded) {
        const scope = row.period === SalesQuotaPeriod.DAILY ? 'hôm nay' : 'đợt này'
        return `${row.productName}: hạn mức ${scope} ${row.quotaQty}, đã bán ${row.usedQty}, còn ${row.remainingQty} — đơn cần ${row.requestedQty}, vượt ${row.exceededQty}`
    }

    /**
     * Gọi lúc duyệt đơn, trong cùng giao dịch: khóa theo mặt hàng để hai đơn duyệt sát nhau không
     * cùng lọt qua phần hạn mức cuối. Đơn đã được quản lý Sale cho phép vượt thì bỏ qua.
     */
    async assertWithinQuota(tx: Prisma.TransactionClient, orderId: string) {
        const order = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            select: { quotaOverrideStatus: true, lines: { select: { productId: true } } },
        })
        if (order.quotaOverrideStatus === SalesOversellStatus.APPROVED) return
        for (const productId of [...new Set(order.lines.map((line) => line.productId))].sort()) {
            const lockKey = `sales-quota:${productId}`
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`
        }
        const exceeded = await this.exceededForOrder(tx, orderId)
        if (!exceeded.length) return
        throw new BadRequestException({
            code: 'SALES_QUOTA_EXCEEDED',
            message: `Không thể duyệt vì vượt hạn mức bán: ${exceeded.map((row) => this.describeExceeded(row)).join('; ')}. Sale cần xin vượt hạn mức, quản lý Sale cho phép thì mới duyệt được.`,
            details: exceeded,
        })
    }

    // ===== Quản lý hạn mức =====

    private async presentQuota(db: Db, quota: Prisma.SalesQuotaGetPayload<{ include: { product: { select: { id: true; code: true; name: true; uom: true } } } }>, at: Date) {
        const active = !quota.closedAt && quota.startsAt <= at && (!quota.endsAt || quota.endsAt > at)
        const upcoming = !quota.closedAt && quota.startsAt > at
        // Hạn mức đã kết thúc vẫn hiện đã bán của cả đợt (hoặc ngày cuối) để đối chiếu.
        const asOf = active ? at : quota.closedAt ?? (quota.endsAt ? new Date(quota.endsAt.getTime() - 1) : at)
        const used = upcoming ? new Prisma.Decimal(0) : await this.usedQty(db, quota, asOf)
        const { from, to } = this.window(quota, asOf)
        return {
            ...quota,
            state: active ? 'ACTIVE' : upcoming ? 'UPCOMING' : 'ENDED',
            usedQty: used.toString(),
            remainingQty: Prisma.Decimal.max(quota.quotaQty.minus(used), 0).toString(),
            windowFrom: from,
            windowTo: to,
        }
    }

    async list(query: { state?: string; productId?: string }) {
        const at = new Date()
        const where: Prisma.SalesQuotaWhereInput =
            query.state === 'ALL'
                ? {}
                : query.state === 'ENDED'
                  ? { OR: [{ closedAt: { not: null } }, { endsAt: { lte: at } }] }
                  : { closedAt: null, OR: [{ endsAt: null }, { endsAt: { gt: at } }] }
        const quotas = await this.prisma.salesQuota.findMany({
            where: { ...where, ...(query.productId ? { productId: query.productId } : {}) },
            include: { product: { select: { id: true, code: true, name: true, uom: true } } },
            orderBy: [{ closedAt: { sort: 'desc', nulls: 'first' } }, { startsAt: 'desc' }],
            take: 200,
        })
        const items: Array<Awaited<ReturnType<SalesQuotaService["presentQuota"]>>> = []
        for (const quota of quotas) items.push(await this.presentQuota(this.prisma, quota, at))
        return { items }
    }

    /** Hạn mức đang áp dụng theo mặt hàng — cho màn nhập đơn hiện "còn được bán theo hạn mức". */
    async activeUsage(productIds?: string[]) {
        const at = new Date()
        const quotas = await this.prisma.salesQuota.findMany({
            where: this.activeWhere(at, productIds),
            include: { product: { select: { id: true, code: true, name: true, uom: true } } },
        })
        const items: Array<Awaited<ReturnType<SalesQuotaService["presentQuota"]>>> = []
        for (const quota of quotas) items.push(await this.presentQuota(this.prisma, quota, at))
        return { items }
    }

    private async assertNoOverlap(
        db: Db,
        productId: string,
        startsAt: Date,
        endsAt: Date | null,
        excludeId?: string,
    ) {
        const clash = await db.salesQuota.findFirst({
            where: {
                productId,
                closedAt: null,
                ...(excludeId ? { id: { not: excludeId } } : {}),
                // Hai khoảng [a, b) và [c, d) chồng nhau khi a < d và c < b (bỏ trống = vô hạn).
                ...(endsAt ? { startsAt: { lt: endsAt } } : {}),
                OR: [{ endsAt: null }, { endsAt: { gt: startsAt } }],
            },
            include: { product: { select: { name: true } } },
        })
        if (clash) {
            throw new BadRequestException({
                code: 'SALES_QUOTA_OVERLAP',
                message: `${clash.product.name} đã có hạn mức trong khoảng thời gian này. Sửa hoặc kết thúc hạn mức cũ trước.`,
            })
        }
    }

    /**
     * Dữ liệu cho bảng đặt hạn mức một lần: mọi mặt hàng đang dùng, kèm tồn được bán của công ty
     * (để quản lý Sale ước lượng) và hạn mức đang / sắp áp dụng nếu có.
     */
    async setup() {
        const at = new Date()
        const [products, legalEntities, openQuotas] = await Promise.all([
            this.prisma.product.findMany({
                where: { status: MasterStatus.ACTIVE },
                select: { id: true, code: true, name: true, uom: true },
                orderBy: { code: 'asc' },
            }),
            this.prisma.legalEntity.findMany({ select: { partyId: true } }),
            this.prisma.salesQuota.findMany({
                where: { closedAt: null, OR: [{ endsAt: null }, { endsAt: { gt: at } }] },
                include: { product: { select: { id: true, code: true, name: true, uom: true } } },
                orderBy: { startsAt: 'asc' },
            }),
        ])
        const states = await this.inventory.stockStates(this.prisma as unknown as Prisma.TransactionClient, {
            ownerPartyIds: legalEntities.map((row) => row.partyId),
        })
        const sellableByProduct = new Map<string, Prisma.Decimal>()
        for (const [key, state] of states.entries()) {
            const productId = key.split(':')[1]
            sellableByProduct.set(productId, (sellableByProduct.get(productId) ?? new Prisma.Decimal(0)).plus(state.sellableQty))
        }
        const quotaByProduct = new Map<string, Awaited<ReturnType<SalesQuotaService['presentQuota']>>>()
        for (const quota of openQuotas) {
            if (!quotaByProduct.has(quota.productId)) quotaByProduct.set(quota.productId, await this.presentQuota(this.prisma, quota, at))
        }
        return {
            items: products.map((product) => ({
                product,
                sellableQty: (sellableByProduct.get(product.id) ?? new Prisma.Decimal(0)).toString(),
                current: quotaByProduct.get(product.id) ?? null,
            })),
        }
    }

    /**
     * Đặt hạn mức cho nhiều mặt hàng một lần, cùng kiểu và thời gian. Mặt hàng đang có hạn mức cùng
     * kiểu thì cập nhật lượng / kết thúc (giữ nguyên lúc bắt đầu để không mất phần đã bán); khác kiểu
     * thì kết thúc hạn mức cũ rồi đặt mới. Lượng bỏ trống (null) = bỏ giới hạn mặt hàng đó.
     */
    async bulkApply(
        dto: {
            period: SalesQuotaPeriod
            startsAt?: string
            endsAt?: string | null
            note?: string
            items: Array<{ productId: string; quotaQty: number | null }>
        },
        actor: SalesActor,
    ) {
        const now = new Date()
        const startsAt = dto.startsAt ? new Date(dto.startsAt) : now
        const endsAt = dto.endsAt ? new Date(dto.endsAt) : null
        if (endsAt && endsAt <= (startsAt > now ? startsAt : now)) {
            throw new BadRequestException({ code: 'SALES_QUOTA_WINDOW_INVALID', message: 'Thời điểm kết thúc phải sau thời điểm bắt đầu và sau hiện tại.' })
        }
        if (dto.items.some((item) => item.quotaQty != null && !(item.quotaQty >= 0))) {
            throw new BadRequestException({ code: 'SALES_QUOTA_QTY_INVALID', message: 'Hạn mức không được âm.' })
        }
        const note = dto.note?.trim() || null
        return this.prisma.$transaction(async (tx) => {
            let created = 0
            let updated = 0
            let removed = 0
            for (const item of dto.items) {
                const open = await tx.salesQuota.findMany({
                    where: { productId: item.productId, closedAt: null, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
                    orderBy: { startsAt: 'asc' },
                })
                if (item.quotaQty == null) {
                    // Bỏ giới hạn: kết thúc mọi hạn mức đang / sắp áp dụng của mặt hàng.
                    for (const quota of open) {
                        await tx.salesQuota.update({ where: { id: quota.id }, data: { closedAt: now, closedById: actor.userId } })
                        removed += 1
                    }
                    continue
                }
                const same = open.find((quota) => quota.period === dto.period && quota.startsAt <= now)
                if (same && startsAt <= now) {
                    await tx.salesQuota.update({
                        where: { id: same.id },
                        data: { quotaQty: new Prisma.Decimal(item.quotaQty), endsAt, ...(note ? { note } : {}) },
                    })
                    for (const other of open.filter((quota) => quota.id !== same.id)) {
                        await tx.salesQuota.update({ where: { id: other.id }, data: { closedAt: now, closedById: actor.userId } })
                    }
                    updated += 1
                    continue
                }
                for (const quota of open) {
                    await tx.salesQuota.update({ where: { id: quota.id }, data: { closedAt: now, closedById: actor.userId } })
                }
                await tx.salesQuota.create({
                    data: {
                        productId: item.productId,
                        period: dto.period,
                        quotaQty: new Prisma.Decimal(item.quotaQty),
                        startsAt,
                        endsAt,
                        note,
                        createdById: actor.userId,
                    },
                })
                created += 1
            }
            return { created, updated, removed }
        })
    }

    async create(
        dto: { productId: string; period: SalesQuotaPeriod; quotaQty: number; startsAt?: string; endsAt?: string | null; note?: string },
        actor: SalesActor,
    ) {
        const startsAt = dto.startsAt ? new Date(dto.startsAt) : new Date()
        const endsAt = dto.endsAt ? new Date(dto.endsAt) : null
        if (endsAt && endsAt <= startsAt) {
            throw new BadRequestException({ code: 'SALES_QUOTA_WINDOW_INVALID', message: 'Thời điểm kết thúc phải sau thời điểm bắt đầu.' })
        }
        if (!(dto.quotaQty >= 0)) {
            throw new BadRequestException({ code: 'SALES_QUOTA_QTY_INVALID', message: 'Hạn mức không được âm.' })
        }
        return this.prisma.$transaction(async (tx) => {
            await this.assertNoOverlap(tx, dto.productId, startsAt, endsAt)
            const quota = await tx.salesQuota.create({
                data: {
                    productId: dto.productId,
                    period: dto.period,
                    quotaQty: new Prisma.Decimal(dto.quotaQty),
                    startsAt,
                    endsAt,
                    note: dto.note?.trim() || null,
                    createdById: actor.userId,
                },
                include: { product: { select: { id: true, code: true, name: true, uom: true } } },
            })
            return this.presentQuota(tx, quota, new Date())
        })
    }

    async update(id: string, dto: { quotaQty?: number; endsAt?: string | null; note?: string | null }) {
        return this.prisma.$transaction(async (tx) => {
            const current = await tx.salesQuota.findUnique({ where: { id } })
            if (!current) throw new NotFoundException('SALES_QUOTA_NOT_FOUND')
            if (current.closedAt) {
                throw new BadRequestException({ code: 'SALES_QUOTA_CLOSED', message: 'Hạn mức đã kết thúc, không sửa được.' })
            }
            const endsAt = dto.endsAt === undefined ? current.endsAt : dto.endsAt ? new Date(dto.endsAt) : null
            if (endsAt && endsAt <= current.startsAt) {
                throw new BadRequestException({ code: 'SALES_QUOTA_WINDOW_INVALID', message: 'Thời điểm kết thúc phải sau thời điểm bắt đầu.' })
            }
            if (dto.quotaQty !== undefined && !(dto.quotaQty >= 0)) {
                throw new BadRequestException({ code: 'SALES_QUOTA_QTY_INVALID', message: 'Hạn mức không được âm.' })
            }
            await this.assertNoOverlap(tx, current.productId, current.startsAt, endsAt, id)
            const quota = await tx.salesQuota.update({
                where: { id },
                data: {
                    ...(dto.quotaQty !== undefined ? { quotaQty: new Prisma.Decimal(dto.quotaQty) } : {}),
                    endsAt,
                    ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
                },
                include: { product: { select: { id: true, code: true, name: true, uom: true } } },
            })
            return this.presentQuota(tx, quota, new Date())
        })
    }

    /** Hết khan hàng: kết thúc hạn mức, đơn mới không bị giới hạn nữa. */
    async close(id: string, actor: SalesActor) {
        const current = await this.prisma.salesQuota.findUnique({ where: { id } })
        if (!current) throw new NotFoundException('SALES_QUOTA_NOT_FOUND')
        if (current.closedAt) return current
        const quota = await this.prisma.salesQuota.update({
            where: { id },
            data: { closedAt: new Date(), closedById: actor.userId },
            include: { product: { select: { id: true, code: true, name: true, uom: true } } },
        })
        return this.presentQuota(this.prisma, quota, new Date())
    }

    // ===== Xin vượt hạn mức =====

    async requestOverride(orderId: string, note: string | null | undefined, actor: SalesActor) {
        return this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id: orderId },
                select: { id: true, orderNo: true, kind: true, status: true, quotaOverrideStatus: true, customer: { select: { name: true } } },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            if (order.status !== SalesOrderStatus.DRAFT && order.status !== SalesOrderStatus.PENDING_REVIEW) {
                throw new BadRequestException({
                    code: 'SALES_QUOTA_OVERRIDE_NOT_ALLOWED',
                    message: `Đơn ${order.orderNo} không còn ở bước nháp/chờ duyệt nên không xin vượt hạn mức được.`,
                })
            }
            if (order.quotaOverrideStatus === SalesOversellStatus.APPROVED) {
                throw new BadRequestException({
                    code: 'SALES_QUOTA_OVERRIDE_ALREADY_APPROVED',
                    message: `Đơn ${order.orderNo} đã được cho phép vượt hạn mức.`,
                })
            }
            const exceeded = await this.exceededForOrder(tx, order.id)
            if (!exceeded.length) {
                throw new BadRequestException({
                    code: 'SALES_QUOTA_NOT_EXCEEDED',
                    message: `Đơn ${order.orderNo} chưa vượt hạn mức bán, không cần xin.`,
                })
            }
            const trimmed = note?.trim() || null
            await tx.salesOrder.update({
                where: { id: order.id },
                data: {
                    quotaOverrideStatus: SalesOversellStatus.REQUESTED,
                    quotaOverrideRequestedAt: new Date(),
                    quotaOverrideRequestedBy: actor.userId,
                    quotaOverrideRequestNote: trimmed,
                    quotaOverrideDecidedAt: null,
                    quotaOverrideDecidedBy: null,
                    quotaOverrideDecisionNote: null,
                },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: order.id,
                eventType: 'QUOTA_OVERRIDE_REQUESTED',
                actorId: actor.userId,
                metadata: { note: trimmed, exceeded } as unknown as Prisma.InputJsonObject,
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ORDER_QUOTA_OVERRIDE_REQUESTED,
                    aggregateType: 'SALES_ORDER',
                    aggregateId: order.id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_QUOTA_OVERRIDE_REQUESTED}:${order.id}:${Date.now()}`,
                    payload: {
                        entityType: 'SALES_ORDER',
                        entityId: order.id,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        quotaSummary: exceeded.map((row) => this.describeExceeded(row)).join('; '),
                        note: trimmed ?? '—',
                        actionRequired: true,
                        recipientPermissionCodes: [PERMISSIONS.sales.oversell],
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
            return { quotaOverrideStatus: SalesOversellStatus.REQUESTED }
        })
    }

    async decideOverride(orderId: string, approve: boolean, note: string | null | undefined, actor: SalesActor) {
        return this.prisma.$transaction(async (tx) => {
            const order = await tx.salesOrder.findUnique({
                where: { id: orderId },
                select: {
                    id: true,
                    orderNo: true,
                    quotaOverrideStatus: true,
                    quotaOverrideRequestedBy: true,
                    createdById: true,
                    submittedById: true,
                    customer: { select: { name: true } },
                },
            })
            if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')
            if (order.quotaOverrideStatus !== SalesOversellStatus.REQUESTED) {
                throw new BadRequestException({
                    code: 'SALES_QUOTA_OVERRIDE_NOT_REQUESTED',
                    message: `Đơn ${order.orderNo} không có yêu cầu vượt hạn mức đang chờ duyệt.`,
                })
            }
            const trimmed = note?.trim() || null
            const status = approve ? SalesOversellStatus.APPROVED : SalesOversellStatus.REJECTED
            await tx.salesOrder.update({
                where: { id: order.id },
                data: {
                    quotaOverrideStatus: status,
                    quotaOverrideDecidedAt: new Date(),
                    quotaOverrideDecidedBy: actor.userId,
                    quotaOverrideDecisionNote: trimmed,
                },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: order.id,
                eventType: approve ? 'QUOTA_OVERRIDE_APPROVED' : 'QUOTA_OVERRIDE_REJECTED',
                actorId: actor.userId,
                metadata: { note: trimmed } as Prisma.InputJsonObject,
            })
            await this.notificationOutbox.emit(
                {
                    eventType: SALES_NOTIFICATION_EVENTS.ORDER_QUOTA_OVERRIDE_DECIDED,
                    aggregateType: 'SALES_ORDER',
                    aggregateId: order.id,
                    dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_QUOTA_OVERRIDE_DECIDED}:${order.id}:${Date.now()}`,
                    payload: {
                        entityType: 'SALES_ORDER',
                        entityId: order.id,
                        orderNo: order.orderNo,
                        customerName: order.customer.name,
                        decisionLabel: approve ? 'được cho phép vượt hạn mức bán' : 'không được vượt hạn mức bán',
                        decisionHint: approve
                            ? 'Đơn được duyệt vượt hạn mức như bình thường.'
                            : 'Giảm lượng đơn về trong hạn mức hoặc chờ hạn mức mới.',
                        note: trimmed ? `Ghi chú: ${trimmed}` : '',
                        actionRequired: false,
                        recipientUserIds: [
                            ...new Set(
                                [order.quotaOverrideRequestedBy, order.createdById, order.submittedById].filter(
                                    (value): value is string => !!value,
                                ),
                            ),
                        ],
                        excludeUserIds: actor.userId ? [actor.userId] : [],
                    },
                },
                tx,
            )
            return { quotaOverrideStatus: status }
        })
    }
}
