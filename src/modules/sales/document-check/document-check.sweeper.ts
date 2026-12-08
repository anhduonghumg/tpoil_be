import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { vnDay } from '../consignment-ledger.service'
import { DocumentCheckService, monthOf } from './document-check.service'

const CURSOR_KEY = 'document-check.cursor'
const FULL_KEY = 'document-check.full-refresh'
const EVERY_MS = 60_000
/** Đọc chồng lại 2 phút: sự kiện ghi trong giao dịch dài có mốc giờ sớm hơn lúc nó hiện ra. Làm mới lặp không hại. */
const OVERLAP_MS = 2 * 60_000
const BATCH = 2000

const ORDER_ENTITIES = ['SALES_ORDER', 'SALES_APPROVAL', 'SALES_WITHDRAWAL', 'SALES_DELIVERY', 'SALES_ORDER_ADJUSTMENT', 'SALES_RETURN'] as const

/** Tháng VN của một thời điểm. */
const vnMonth = (at: Date) => vnDay(at).slice(0, 7)
/** Tháng trước của YYYY-MM. */
function previousMonth(month: string) {
    const [year, mm] = month.split('-').map(Number)
    return mm === 1 ? `${year - 1}-12` : `${year}-${String(mm - 1).padStart(2, '0')}`
}

/**
 * Giữ danh sách Theo dõi chứng từ luôn đúng (chỉ chạy ở tiến trình APP_TYPE=worker):
 * - mỗi phút đọc sự kiện nghiệp vụ bán hàng (ghi cùng giao dịch với mọi thay đổi trạng thái — không sót) và bản ký số
 *   mới, quy ra khách × tháng bị ảnh hưởng rồi làm mới đúng các bộ đó;
 * - mỗi ngày (sau 1 giờ sáng) làm mới toàn bộ tháng này và tháng trước.
 */
@Injectable()
export class DocumentCheckSweeper implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(DocumentCheckSweeper.name)
    private timer?: NodeJS.Timeout
    private running = false

    constructor(
        private readonly prisma: PrismaService,
        private readonly check: DocumentCheckService,
    ) {}

    onApplicationBootstrap() {
        if (process.env.APP_TYPE !== 'worker') return
        this.timer = setInterval(() => void this.tick(), EVERY_MS)
        this.timer.unref()
        void this.tick()
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer)
    }

    async tick() {
        if (this.running) return
        this.running = true
        try {
            await this.sweep()
            await this.daily()
        } catch (error) {
            this.logger.warn(`Quét theo dõi chứng từ lỗi: ${String(error)}`)
        } finally {
            this.running = false
        }
    }

    /** Làm mới các bộ bị ảnh hưởng bởi sự kiện từ lần quét trước. Trả về số bộ đã làm mới. */
    async sweep(now = new Date()) {
        const cursor = await this.readSetting<{ at: string }>(CURSOR_KEY)
        if (!cursor) {
            // Lần đầu: để lần làm mới cả tháng lo phần cũ, từ giờ mới theo sự kiện.
            await this.writeSetting(CURSOR_KEY, { at: now.toISOString() })
            return 0
        }
        const since = new Date(new Date(cursor.at).getTime() - OVERLAP_MS)
        const [events, signed] = await Promise.all([
            this.prisma.salesWorkflowEvent.findMany({
                where: { occurredAt: { gt: since, lte: now }, entityType: { in: [...ORDER_ENTITIES] } },
                orderBy: { occurredAt: 'asc' },
                take: BATCH,
                select: { entityType: true, entityId: true, occurredAt: true },
            }),
            this.prisma.signingDocument.findMany({
                where: {
                    sourceType: { in: ['SALES_ORDER', 'CONSIGNMENT_STATEMENT'] },
                    customerPartyId: { not: null },
                    OR: [
                        { createdAt: { gt: since, lte: now } },
                        { completedAt: { gt: since, lte: now } },
                        { reviewedAt: { gt: since, lte: now } },
                        { sentAt: { gt: since, lte: now } },
                        { cancelledAt: { gt: since, lte: now } },
                    ],
                },
                select: { sourceType: true, sourceKey: true, customerPartyId: true, documentDate: true },
            }),
        ])
        const targets = await this.targetsOf(events)
        // Đổi / hủy người phụ trách khách (có thể lùi ngày): làm mới các bộ đã có từ tháng áp dụng trở đi.
        const ownerChanges = await this.prisma.customerOwnerChange.findMany({
            where: { OR: [{ createdAt: { gt: since, lte: now } }, { cancelledAt: { gt: since, lte: now } }], source: { not: 'BACKFILL' } },
            select: { partyId: true, effectiveFrom: true },
        })
        if (ownerChanges.length) {
            const sets = await this.prisma.documentCheckSet.findMany({
                where: { OR: ownerChanges.map((change) => ({ customerPartyId: change.partyId, month: { gte: new Date(`${monthOf(change.effectiveFrom)}-01T00:00:00.000Z`) } })) },
                select: { customerPartyId: true, month: true },
            })
            for (const set of sets) targets.add(`${set.customerPartyId}|${monthOf(set.month)}`)
        }
        for (const row of signed) {
            const month = row.sourceType === 'CONSIGNMENT_STATEMENT' ? row.sourceKey.split(':')[1] : row.documentDate ? monthOf(row.documentDate) : null
            if (month) targets.add(`${row.customerPartyId}|${month}`)
        }
        let done = 0
        for (const target of targets) {
            const [customerPartyId, month] = target.split('|')
            try {
                await this.check.refresh(customerPartyId, month)
                done += 1
            } catch (error) {
                this.logger.warn(`Không làm mới được chứng từ ${customerPartyId} tháng ${month}: ${String(error)}`)
            }
        }
        // Lô đầy: lần sau đọc tiếp từ sự kiện cuối; không thì tới "now".
        const next = events.length === BATCH ? events[events.length - 1].occurredAt : now
        await this.writeSetting(CURSOR_KEY, { at: next.toISOString() })
        return done
    }

    /** Sự kiện → các bộ khách × tháng: tháng của đơn, và tháng xảy ra sự kiện (giao / trả hàng vào bảng kê tháng đó). */
    async targetsOf(events: { entityType: string; entityId: string; occurredAt: Date }[]) {
        const ids = (type: string) => [...new Set(events.filter((e) => e.entityType === type).map((e) => e.entityId))]
        const [approvals, withdrawals, deliveries, adjustments, returns] = await Promise.all([
            this.prisma.salesApprovalRequest.findMany({ where: { id: { in: ids('SALES_APPROVAL') } }, select: { id: true, salesOrderId: true } }),
            this.prisma.salesLotWithdrawalRequest.findMany({ where: { id: { in: ids('SALES_WITHDRAWAL') } }, select: { id: true, salesOrderId: true } }),
            this.prisma.salesDelivery.findMany({ where: { id: { in: ids('SALES_DELIVERY') } }, select: { id: true, salesOrderId: true, deliveredAt: true } }),
            this.prisma.salesOrderAdjustment.findMany({ where: { id: { in: ids('SALES_ORDER_ADJUSTMENT') } }, select: { id: true, salesOrderId: true } }),
            this.prisma.salesReturn.findMany({ where: { id: { in: ids('SALES_RETURN') } }, select: { id: true, salesOrderId: true } }),
        ])
        const orderOf = new Map<string, string | null>()
        for (const row of [...approvals, ...withdrawals, ...deliveries, ...adjustments, ...returns]) orderOf.set(row.id, row.salesOrderId)
        const extraMonth = new Map(deliveries.filter((d) => d.deliveredAt).map((d) => [d.id, vnMonth(d.deliveredAt!)]))

        const links: { orderId: string; month: string; extra?: string }[] = []
        for (const event of events) {
            const orderId = event.entityType === 'SALES_ORDER' ? event.entityId : orderOf.get(event.entityId)
            if (orderId) links.push({ orderId, month: vnMonth(event.occurredAt), extra: extraMonth.get(event.entityId) })
        }
        const orders = await this.prisma.salesOrder.findMany({
            where: { id: { in: [...new Set(links.map((l) => l.orderId))] } },
            select: { id: true, customerPartyId: true, orderDate: true },
        })
        const byId = new Map(orders.map((o) => [o.id, o]))
        const targets = new Set<string>()
        for (const link of links) {
            const order = byId.get(link.orderId)
            if (!order) continue
            targets.add(`${order.customerPartyId}|${monthOf(order.orderDate)}`)
            targets.add(`${order.customerPartyId}|${link.month}`)
            if (link.extra) targets.add(`${order.customerPartyId}|${link.extra}`)
        }
        return targets
    }

    /** Mỗi ngày một lần (từ 1 giờ sáng giờ VN): làm mới cả tháng này và tháng trước. */
    async daily(now = new Date()) {
        const today = vnDay(now)
        const vnHour = new Date(now.getTime() + 7 * 3600_000).getUTCHours()
        const last = await this.readSetting<{ day: string }>(FULL_KEY)
        if (last?.day === today || (last && vnHour < 1)) return null
        await this.writeSetting(FULL_KEY, { day: today })
        const month = today.slice(0, 7)
        const results = [await this.check.refreshMonth(previousMonth(month)), await this.check.refreshMonth(month)]
        this.logger.log(`Làm mới theo dõi chứng từ: ${results.map((r) => `${r.month} ${r.customers} khách${r.failed ? `, lỗi ${r.failed}` : ''}`).join('; ')}`)
        return results
    }

    private async readSetting<T>(key: string): Promise<T | null> {
        const row = await this.prisma.appSetting.findUnique({ where: { key } })
        return (row?.value as T | undefined) ?? null
    }

    private async writeSetting(key: string, value: object) {
        await this.prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } })
    }
}
