import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { DocumentCheckItem, DocumentCheckKind, Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { DocumentSigningService, SignableDocument } from 'src/modules/document-signing/document-signing.service'
import { SalesConsignmentStatementService } from '../sales-consignment-statement.service'
import { REPRINT_REASONS, type ReprintReason } from './document-check.reasons'
import { parsePaperCode, stampPrintQrs, withPrintMark } from './paper-qr'
import { ownersAtDetailed, vnToday } from 'src/modules/customers/customer-owner-history'

/** Giá trị xuất hiện nhiều nhất (bỏ trống); hòa thì giá trị gặp trước. */
function mostCommon(values: (string | null)[]): string | null {
    const counts = new Map<string, number>()
    for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1)
    let best: string | null = null
    for (const [value, count] of counts) if (!best || count > counts.get(best)!) best = value
    return best
}

export type PaperScanResult = {
    code: string
    result: 'RECEIVED' | 'OUTDATED' | 'DUPLICATE' | 'INTERNAL' | 'INACTIVE' | 'NOT_FOUND' | 'INVALID'
    message?: string
    seq?: number
    itemId?: string
    setId?: string
    documentNo?: string
    customerCode?: string
    month?: string
    printNo?: number | null
    version?: number | null
}

/** Hai loại chứng từ theo dõi: đơn (lô / lẻ) và bảng kê giao nhận tháng — cùng định danh với ký số. */
export type TrackedSourceType = 'SALES_ORDER' | 'CONSIGNMENT_STATEMENT'
export type PaperSource = { sourceType: TrackedSourceType; sourceKey: string }

export { REPRINT_REASONS, type ReprintReason }
export type PaperPrintContext = { userId: string; reason?: ReprintReason; note?: string }
/** Chèn dấu ẩn (để đóng mã QR) vào HTML của một chứng từ theo định danh của nó; chứng từ không theo dõi giữ nguyên. */
export type PrintDecorator = (sourceKey: string, html: string) => string

/** Đơn chưa duyệt / bị từ chối / đã hủy không phải chứng từ phải thu. */
export const NOT_TRACKED = new Set(['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'CANCELLED'])
/** Bản khách ký số làm tờ "đủ". */
const BUYER_OK = new Set(['VALID', 'ACCEPTED'])
const DIGITAL_RANK: Record<string, number> = { PENDING: 1, SIGNED: 2, SENT: 3, REVIEW: 4, BUYER_SIGNED: 5 }

const MONTH = /^(\d{4})-(\d{2})$/

/** Kỳ tháng YYYY-MM → ngày đầu, ngày cuối (UTC, kiểu ngày). */
export function monthPeriod(month: string) {
    const match = MONTH.exec(month ?? '')
    const monthNo = match ? Number(match[2]) : 0
    if (!match || monthNo < 1 || monthNo > 12) throw new BadRequestException({ code: 'MONTH_INVALID', message: 'Tháng phải có dạng YYYY-MM.' })
    const year = Number(match[1])
    return { from: new Date(Date.UTC(year, monthNo - 1, 1)), to: new Date(Date.UTC(year, monthNo, 0)) }
}
/** Ngày kiểu ngày (UTC 00:00) → YYYY-MM. */
export const monthOf = (date: Date) => date.toISOString().slice(0, 7)

type DigitalRow = { id: string; status: string; sourceKey: string; sourceType: string; sourceHash: string; sentAt: Date | null; children: { status: string }[] }

function digitalStateOf(row: DigitalRow) {
    if (row.status !== 'SIGNED') return 'PENDING'
    const buyer = row.children.map((child) => child.status)
    if (buyer.some((status) => BUYER_OK.has(status))) return 'BUYER_SIGNED'
    if (buyer.includes('NEEDS_REVIEW')) return 'REVIEW'
    return row.sentAt ? 'SENT' : 'SIGNED'
}

/**
 * Tình trạng một tờ từ các mốc giấy + ký số:
 * - đủ bằng giấy: bản giấy nhận về đúng phiên bản hiện tại;
 * - đủ bằng ký số: khách ký hợp lệ (hoặc đã chấp nhận) trên bản công ty ký đúng nội dung hiện tại;
 * - khác nội dung: chưa đủ mà đã in / nhận / ký số trên nội dung cũ — phải làm lại.
 */
export function itemOutcome(item: Pick<DocumentCheckItem, 'version' | 'printedVersion' | 'paperReceivedVersion' | 'digitalState' | 'digitalCurrent'>) {
    const paperDone = item.paperReceivedVersion === item.version
    const digitalDone = item.digitalState === 'BUYER_SIGNED' && item.digitalCurrent
    const complete = paperDone || digitalDone
    const stale =
        !complete &&
        ((item.paperReceivedVersion != null && item.paperReceivedVersion < item.version) ||
            (item.printedVersion != null && item.printedVersion < item.version) ||
            (item.digitalState != null && item.digitalState !== 'PENDING' && !item.digitalCurrent))
    return { complete, completeChannel: paperDone ? 'PAPER' : digitalDone ? 'DIGITAL' : null, stale }
}

/**
 * Theo dõi chứng từ (thay file Excel "Danh sách chứng từ"): bộ chứng từ tháng của mỗi khách gồm đơn lô, đơn lẻ và
 * bảng kê giao nhận; mỗi tờ theo dõi cả bản giấy (in, gửi thư, nhận về) lẫn ký số, có phiên bản theo nội dung để
 * biết bản đã in / đã ký còn đúng không và chặn in trùng.
 */
@Injectable()
export class DocumentCheckService {
    private readonly logger = new Logger(DocumentCheckService.name)

    constructor(
        private readonly prisma: PrismaService,
        private readonly signing: DocumentSigningService,
        private readonly consignment: SalesConsignmentStatementService,
    ) {}

    // ---------- Lập / cập nhật danh sách tờ ----------

    /** Lập lại các tờ phát sinh của một khách trong một tháng, rồi tính lại tình trạng cả bộ. */
    async refresh(customerPartyId: string, month: string) {
        const { from, to } = monthPeriod(month)
        const set = await this.ensureSet(customerPartyId, from)
        const [orders, existing] = await Promise.all([
            this.prisma.salesOrder.findMany({
                where: { customerPartyId, orderDate: { gte: from, lte: to } },
                orderBy: [{ orderDate: 'asc' }, { orderNo: 'asc' }],
                select: { id: true, status: true, kind: true, salesOwnerEmpId: true },
            }),
            this.prisma.documentCheckItem.findMany({ where: { setId: set.id }, select: { id: true, sourceType: true, sourceKey: true, active: true } }),
        ])
        const seen = new Set<string>()
        const touchedSets = new Set<string>([set.id])
        for (const order of orders) {
            if (NOT_TRACKED.has(order.status)) continue
            const doc = await this.signing.provider('SALES_ORDER').resolve({ orderId: order.id })
            seen.add(`SALES_ORDER:${doc.sourceKey}`)
            const moved = await this.upsertItem(set.id, order.kind === 'LOT' ? 'LOT_ORDER' : 'RETAIL_ORDER', 'SALES_ORDER', doc)
            if (moved) touchedSets.add(moved)
        }
        const statement = await this.consignment.buildData({ customerPartyId, month })
        if (statement.hasConsignment || statement.deliveries.length) {
            const doc = await this.signing.provider('CONSIGNMENT_STATEMENT').resolve({ customerPartyId, month })
            seen.add(`CONSIGNMENT_STATEMENT:${doc.sourceKey}`)
            await this.upsertItem(set.id, 'DELIVERY_STATEMENT', 'CONSIGNMENT_STATEMENT', doc)
        }
        // Đơn bị hủy, chuyển tháng / chuyển khách, bảng kê hết phát sinh: không xóa (có thể đã in, đã gửi) — đánh dấu thôi.
        for (const item of existing) {
            if (!item.active || seen.has(`${item.sourceType}:${item.sourceKey}`)) continue
            await this.prisma.$transaction([
                this.prisma.documentCheckItem.update({ where: { id: item.id }, data: { active: false } }),
                this.prisma.documentCheckEvent.create({ data: { setId: set.id, itemId: item.id, type: 'DEACTIVATED' } }),
            ])
        }
        await this.assignOwners(set.id, customerPartyId, to, orders.filter((order) => !NOT_TRACKED.has(order.status)))
        for (const setId of touchedSets) await this.recompute(setId)
        return this.prisma.documentCheckSet.findUniqueOrThrow({ where: { id: set.id } })
    }

    /**
     * Người phụ trách CỦA THÁNG (đổi người về sau không đổi tháng cũ), tra tại cuối tháng (tháng đang chạy: hôm nay):
     * 1. có dòng lịch sử do người dùng khai (đổi người kèm ngày áp dụng, kể cả khai lùi ngày) bao trùm → theo lịch sử;
     * 2. không có (tháng trước khi có lịch sử) → theo bằng chứng lưu sẵn: người đứng trên đơn trong tháng (nhiều người
     *    thì người đứng nhiều đơn nhất), kế toán trên hóa đơn của các đơn đó;
     * 3. vẫn không có → mốc ban đầu của lịch sử, rồi người phụ trách hiện tại.
     */
    private async assignOwners(setId: string, customerPartyId: string, monthEnd: Date, orders: { id: string; salesOwnerEmpId: string | null }[]) {
        const asOf = new Date(Math.min(monthEnd.getTime(), vnToday().getTime()))
        const [invoices, history, party] = await Promise.all([
            orders.length
                ? this.prisma.salesInvoice.findMany({
                      where: { salesOrderId: { in: orders.map((order) => order.id) }, accountantEmployeeId: { not: null } },
                      select: { accountantEmployeeId: true },
                  })
                : Promise.resolve([]),
            ownersAtDetailed(this.prisma, customerPartyId, asOf),
            this.prisma.party.findUnique({ where: { id: customerPartyId }, select: { salesOwnerEmpId: true, accountingOwnerEmpId: true, documentOwnerEmpId: true } }),
        ])
        const pick = (evidence: (string | null)[], role: 'SALES' | 'ACCOUNTING' | 'DOCUMENT', current: string | null | undefined) => {
            const recorded = history[role]
            if (recorded?.declared) return recorded.employeeId
            return mostCommon(evidence) ?? (recorded ? recorded.employeeId : (current ?? null))
        }
        const owners = {
            salesOwnerEmpId: pick(orders.map((order) => order.salesOwnerEmpId), 'SALES', party?.salesOwnerEmpId),
            accountingOwnerEmpId: pick(invoices.map((invoice) => invoice.accountantEmployeeId), 'ACCOUNTING', party?.accountingOwnerEmpId),
            documentOwnerEmpId: pick([], 'DOCUMENT', party?.documentOwnerEmpId),
        }
        await this.prisma.documentCheckSet.update({ where: { id: setId }, data: owners })
    }

    /** Làm mới mọi khách có phát sinh trong tháng (quét đêm, nút làm mới của màn tổng hợp). */
    async refreshMonth(month: string) {
        const { from, to } = monthPeriod(month)
        const [ordered, delivered, known] = await Promise.all([
            this.prisma.salesOrder.findMany({
                where: { orderDate: { gte: from, lte: to }, status: { notIn: [...NOT_TRACKED] as never } },
                distinct: ['customerPartyId'],
                select: { customerPartyId: true },
            }),
            this.consignment.candidateCustomers(month),
            this.prisma.documentCheckSet.findMany({ where: { month: from }, select: { customerPartyId: true } }),
        ])
        const customers = new Set([...ordered.map((r) => r.customerPartyId), ...delivered.map((c) => c.id), ...known.map((r) => r.customerPartyId)])
        let failed = 0
        for (const customerPartyId of customers) {
            try {
                await this.refresh(customerPartyId, month)
            } catch (error) {
                failed += 1
                this.logger.warn(`Không làm mới được chứng từ ${customerPartyId} tháng ${month}: ${String(error)}`)
            }
        }
        return { month, customers: customers.size, failed }
    }

    /** Làm mới bộ chứa các chứng từ này (đơn mới duyệt chưa kịp vào danh sách khi in). */
    async refreshSources(sources: PaperSource[]) {
        const targets = new Map<string, { customerPartyId: string; month: string }>()
        const orderIds = sources.filter((s) => s.sourceType === 'SALES_ORDER').map((s) => s.sourceKey)
        if (orderIds.length) {
            const orders = await this.prisma.salesOrder.findMany({
                where: { id: { in: orderIds }, status: { notIn: [...NOT_TRACKED] as never } },
                select: { customerPartyId: true, orderDate: true },
            })
            for (const order of orders) {
                const month = monthOf(order.orderDate)
                targets.set(`${order.customerPartyId}|${month}`, { customerPartyId: order.customerPartyId, month })
            }
        }
        for (const source of sources.filter((s) => s.sourceType === 'CONSIGNMENT_STATEMENT')) {
            const [customerPartyId, month] = source.sourceKey.split(':')
            targets.set(`${customerPartyId}|${month}`, { customerPartyId, month })
        }
        for (const target of targets.values()) await this.refresh(target.customerPartyId, target.month)
    }

    private async ensureSet(customerPartyId: string, month: Date) {
        return this.prisma.documentCheckSet.upsert({
            where: { customerPartyId_month: { customerPartyId, month } },
            create: { customerPartyId, month },
            update: {},
            select: { id: true },
        })
    }

    /** Thêm / cập nhật một tờ. Nội dung đổi thì lên phiên bản. Trả về id bộ cũ nếu tờ vừa chuyển bộ. */
    private async upsertItem(setId: string, kind: DocumentCheckKind, sourceType: TrackedSourceType, doc: SignableDocument): Promise<string | null> {
        const contentHash = doc.contentHash ?? doc.hash
        const documentDate = doc.documentDate ?? new Date()
        const found = await this.prisma.documentCheckItem.findUnique({ where: { sourceType_sourceKey: { sourceType, sourceKey: doc.sourceKey } } })
        if (!found) {
            try {
                await this.prisma.documentCheckItem.create({
                    data: { setId, kind, sourceType, sourceKey: doc.sourceKey, documentNo: doc.documentNo, documentDate, contentHash, signHash: doc.hash },
                })
                return null
            } catch (error) {
                // Hai tiến trình cùng lập (worker + nút làm mới): bên kia đã tạo thì cập nhật như thường.
                if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error
                return this.upsertItem(setId, kind, sourceType, doc)
            }
        }
        const changed = found.contentHash !== contentHash
        const version = changed ? found.version + 1 : found.version
        const events: Prisma.DocumentCheckEventCreateManyInput[] = []
        if (changed && (found.printCount > 0 || found.paperReceivedAt || found.digitalState)) {
            events.push({ setId, itemId: found.id, type: 'CONTENT_CHANGED', version, meta: { fromVersion: found.version } })
        }
        if (!found.active) events.push({ setId, itemId: found.id, type: 'REACTIVATED', version })
        const same =
            !changed &&
            found.active &&
            found.setId === setId &&
            found.kind === kind &&
            found.documentNo === doc.documentNo &&
            found.signHash === doc.hash &&
            found.documentDate.getTime() === documentDate.getTime()
        if (!same) {
            await this.prisma.$transaction([
                this.prisma.documentCheckItem.update({
                    where: { id: found.id },
                    data: { setId, kind, documentNo: doc.documentNo, documentDate, active: true, contentHash, version, signHash: doc.hash },
                }),
                this.prisma.documentCheckEvent.createMany({ data: events }),
            ])
        }
        return found.setId !== setId ? found.setId : null
    }

    /** Tính lại trạng thái ký số + đủ / khác nội dung của từng tờ, rồi tiến độ cả bộ. */
    async recompute(setId: string) {
        const items = await this.prisma.documentCheckItem.findMany({ where: { setId } })
        const active = items.filter((item) => item.active)
        const digital: DigitalRow[] = active.length
            ? await this.prisma.signingDocument.findMany({
                  where: {
                      party: 'SELLER',
                      status: { in: ['PENDING', 'SIGNING', 'SIGNED'] },
                      OR: active.map((item) => ({ sourceType: item.sourceType, sourceKey: item.sourceKey })),
                  },
                  orderBy: { createdAt: 'desc' },
                  select: {
                      id: true,
                      status: true,
                      sourceType: true,
                      sourceKey: true,
                      sourceHash: true,
                      sentAt: true,
                      children: { where: { party: 'BUYER' }, select: { status: true } },
                  },
              })
            : []
        const counts: Record<DocumentCheckKind, [number, number]> = { LOT_ORDER: [0, 0], RETAIL_ORDER: [0, 0], DELIVERY_STATEMENT: [0, 0] }
        let staleCount = 0
        const best = (list: DigitalRow[]) =>
            list.reduce<DigitalRow | null>((top, row) => (!top || DIGITAL_RANK[digitalStateOf(row)] > DIGITAL_RANK[digitalStateOf(top)] ? row : top), null)
        for (const item of active) {
            const rows = digital.filter((row) => row.sourceType === item.sourceType && row.sourceKey === item.sourceKey)
            const pick = best(rows.filter((row) => row.sourceHash === item.signHash)) ?? best(rows)
            const next = {
                digitalState: pick ? digitalStateOf(pick) : null,
                digitalSellerId: pick?.id ?? null,
                digitalCurrent: pick ? pick.sourceHash === item.signHash : false,
            }
            const outcome = itemOutcome({ ...item, ...next })
            const changed =
                next.digitalState !== item.digitalState ||
                next.digitalSellerId !== item.digitalSellerId ||
                next.digitalCurrent !== item.digitalCurrent ||
                outcome.complete !== item.complete ||
                outcome.completeChannel !== item.completeChannel ||
                outcome.stale !== item.stale
            if (changed) await this.prisma.documentCheckItem.update({ where: { id: item.id }, data: { ...next, ...outcome } })
            counts[item.kind][0] += 1
            if (outcome.complete) counts[item.kind][1] += 1
            if (outcome.stale) staleCount += 1
        }
        const total = active.length
        const done = Object.values(counts).reduce((sum, [, d]) => sum + d, 0)
        await this.prisma.documentCheckSet.update({
            where: { id: setId },
            data: {
                lotTotal: counts.LOT_ORDER[0],
                lotDone: counts.LOT_ORDER[1],
                retailTotal: counts.RETAIL_ORDER[0],
                retailDone: counts.RETAIL_ORDER[1],
                statementTotal: counts.DELIVERY_STATEMENT[0],
                statementDone: counts.DELIVERY_STATEMENT[1],
                staleCount,
                autoStatus: total === 0 ? 'NONE' : done === total ? 'COMPLETE' : 'INCOMPLETE',
                refreshedAt: new Date(),
            },
        })
    }

    // ---------- In giấy: ghi lần in, chặn in trùng ----------

    /**
     * In giấy chứng từ được theo dõi: kiểm tra in trùng → dựng PDF → ghi lần in. Tờ đã in / đã gửi / đã nhận / đã đủ
     * phải có lý do; tờ đã đủ bằng ký số chỉ được in bản lưu nội bộ. Chứng từ không theo dõi (đơn chưa duyệt) in bình thường.
     */
    async paperPrint<R extends { buffer: Buffer }>(sources: PaperSource[], ctx: PaperPrintContext, render: (decorate: PrintDecorator) => Promise<R>): Promise<R> {
        const items = await this.checkPaperPrint(sources, ctx)
        // Giữ số lần in trước khi dựng: mã QR cần số thứ tự của lần in. Dựng lỗi thì trả lại.
        const prints = await this.commitPaperPrint(items, ctx)
        const internal = ctx.reason === 'INTERNAL_COPY'
        const bySource = new Map(prints.map((print) => [print.sourceKey, print]))
        const decorate: PrintDecorator = (sourceKey, html) => {
            const print = internal ? undefined : bySource.get(sourceKey)
            return print ? withPrintMark(html, print.seq) : html
        }
        try {
            const result = await render(decorate)
            // Bản lưu nội bộ không mang mã QR: không phải bản gửi khách để nhận về.
            if (internal || !prints.length) return result
            return { ...result, buffer: await stampPrintQrs(result.buffer, prints) }
        } catch (error) {
            await this.rollbackPaperPrint(items, prints)
            throw error
        }
    }

    /** Dựng PDF lỗi: bỏ các lần in vừa giữ, trả số lần in / bản đã in về như trước. */
    private async rollbackPaperPrint(items: DocumentCheckItem[], prints: { seq: number }[]) {
        if (!prints.length) return
        await this.prisma.$transaction([
            this.prisma.documentCheckEvent.deleteMany({ where: { seq: { in: prints.map((print) => print.seq) } } }),
            ...items.map((item) =>
                this.prisma.documentCheckItem.update({
                    where: { id: item.id },
                    data: { printCount: { decrement: 1 }, printedVersion: item.printedVersion, lastPrintedAt: item.lastPrintedAt, lastPrintedById: item.lastPrintedById },
                }),
            ),
        ])
        for (const setId of new Set(items.map((item) => item.setId))) await this.recompute(setId)
    }

    async checkPaperPrint(sources: PaperSource[], ctx: PaperPrintContext) {
        if (!sources.length) return []
        const reason = ctx.reason
        if (reason && !(reason in REPRINT_REASONS)) throw new BadRequestException({ code: 'PRINT_REASON_INVALID', message: 'Lý do in lại không hợp lệ.' })
        const find = () =>
            this.prisma.documentCheckItem.findMany({
                where: { active: true, OR: sources.map((s) => ({ sourceType: s.sourceType, sourceKey: s.sourceKey })) },
            })
        let items = await find()
        if (items.length < sources.length) {
            await this.refreshSources(sources.filter((s) => !items.some((i) => i.sourceType === s.sourceType && i.sourceKey === s.sourceKey)))
            items = await find()
        }
        const previous = items.filter((item) => item.printCount > 0 || item.mailedAt || item.paperReceivedAt || item.complete)
        const digital = items.filter((item) => item.completeChannel === 'DIGITAL')
        const missing = (previous.length > 0 && !reason) || (digital.length > 0 && reason !== 'INTERNAL_COPY') || (reason === 'OTHER' && !ctx.note?.trim())
        if (missing) {
            const users = await this.userNames(previous.map((item) => item.lastPrintedById))
            throw new ConflictException({
                code: 'PRINT_REASON_REQUIRED',
                message: digital.length
                    ? 'Có chứng từ khách đã ký số đủ: chỉ in được bản lưu nội bộ.'
                    : `Có ${previous.length} chứng từ đã in hoặc đã gửi khách trước đó. Chọn lý do in lại.`,
                details: {
                    internalOnly: digital.length > 0,
                    reasons: REPRINT_REASONS,
                    items: previous.map((item) => ({
                        documentNo: item.documentNo,
                        printCount: item.printCount,
                        lastPrintedAt: item.lastPrintedAt,
                        lastPrintedBy: item.lastPrintedById ? (users.get(item.lastPrintedById) ?? null) : null,
                        mailedAt: item.mailedAt,
                        paperReceivedAt: item.paperReceivedAt,
                        completeChannel: item.completeChannel,
                        stale: item.stale,
                    })),
                },
            })
        }
        return items
    }

    /** Ghi lần in (số lần in tăng nguyên tử) — mỗi lần in một sự kiện có số thứ tự riêng (sẽ in lên mã QR). */
    async commitPaperPrint(items: DocumentCheckItem[], ctx: PaperPrintContext) {
        if (!items.length) return []
        const internal = ctx.reason === 'INTERNAL_COPY'
        const now = new Date()
        const events = await this.prisma.$transaction(async (tx) => {
            const out: { itemId: string; sourceKey: string; documentNo: string; version: number; seq: number; printNo: number }[] = []
            for (const item of items) {
                const updated = await tx.documentCheckItem.update({
                    where: { id: item.id },
                    data: {
                        printCount: { increment: 1 },
                        lastPrintedAt: now,
                        lastPrintedById: ctx.userId,
                        ...(internal ? {} : { printedVersion: item.version }),
                    },
                    select: { printCount: true, version: true },
                })
                const event = await tx.documentCheckEvent.create({
                    data: {
                        setId: item.setId,
                        itemId: item.id,
                        type: 'PRINTED',
                        version: updated.version,
                        printNo: updated.printCount,
                        reason: ctx.reason ?? null,
                        note: ctx.note?.trim() || null,
                        internal,
                        userId: ctx.userId,
                        at: now,
                    },
                    select: { seq: true },
                })
                out.push({ itemId: item.id, sourceKey: item.sourceKey, documentNo: item.documentNo, version: updated.version, seq: event.seq, printNo: updated.printCount })
            }
            return out
        })
        for (const setId of new Set(items.map((item) => item.setId))) await this.recompute(setId)
        return events
    }

    // ---------- Gửi thư / nhận bản giấy / kế toán xác nhận ----------

    /** Đánh dấu đã gửi thư. Theo bộ: mọi tờ đã in chưa nhận về; theo tờ: đúng các tờ chọn. Ngày gửi do người dùng chọn. */
    async markMailed(input: { setIds?: string[]; itemIds?: string[]; date: string; userId: string; note?: string }) {
        const date = this.day(input.date)
        const items = input.itemIds?.length
            ? await this.prisma.documentCheckItem.findMany({ where: { id: { in: input.itemIds }, active: true } })
            : await this.prisma.documentCheckItem.findMany({
                  where: { setId: { in: input.setIds ?? [] }, active: true, printCount: { gt: 0 }, paperReceivedAt: null },
              })
        const setIds = new Set([...(input.setIds ?? []), ...items.map((item) => item.setId)])
        if (!setIds.size) throw new BadRequestException({ code: 'NOTHING_SELECTED', message: 'Chọn bộ chứng từ hoặc tờ cần đánh dấu.' })
        const note = input.note?.trim() || null
        await this.prisma.$transaction([
            this.prisma.documentCheckItem.updateMany({ where: { id: { in: items.map((item) => item.id) } }, data: { mailedAt: date } }),
            this.prisma.documentCheckSet.updateMany({ where: { id: { in: [...setIds] } }, data: { mailedAt: date } }),
            this.prisma.documentCheckEvent.createMany({
                data: [
                    ...items.map((item) => ({
                        setId: item.setId,
                        itemId: item.id,
                        type: 'MAILED',
                        version: item.printedVersion ?? item.version,
                        date,
                        userId: input.userId,
                        note,
                    })),
                    ...[...setIds].filter((id) => !items.some((item) => item.setId === id)).map((setId) => ({ setId, type: 'MAILED', date, userId: input.userId, note })),
                ],
            }),
        ])
        return { sets: setIds.size, items: items.length }
    }

    /**
     * Đánh dấu đã nhận bản giấy khách ký. Bản nhận về là bản của lần in gần nhất (chưa in thì coi là bản hiện tại).
     * Theo bộ: mọi tờ đã in mà chưa nhận đúng phiên bản đó.
     */
    async markReceived(input: { setIds?: string[]; itemIds?: string[]; date: string; userId: string; note?: string }) {
        const date = this.day(input.date)
        const candidates = input.itemIds?.length
            ? await this.prisma.documentCheckItem.findMany({ where: { id: { in: input.itemIds }, active: true } })
            : await this.prisma.documentCheckItem.findMany({ where: { setId: { in: input.setIds ?? [] }, active: true, printCount: { gt: 0 } } })
        const items = candidates.filter((item) => item.paperReceivedVersion !== (item.printedVersion ?? item.version))
        const setIds = new Set([...(input.setIds ?? []), ...items.map((item) => item.setId)])
        if (!setIds.size) throw new BadRequestException({ code: 'NOTHING_SELECTED', message: 'Chọn bộ chứng từ hoặc tờ cần đánh dấu.' })
        const note = input.note?.trim() || null
        await this.prisma.$transaction([
            ...items.map((item) =>
                this.prisma.documentCheckItem.update({
                    where: { id: item.id },
                    data: { paperReceivedAt: date, paperReceivedVersion: item.printedVersion ?? item.version, paperReceivedById: input.userId },
                }),
            ),
            this.prisma.documentCheckSet.updateMany({ where: { id: { in: [...setIds] } }, data: { receivedAt: date } }),
            this.prisma.documentCheckEvent.createMany({
                data: items.map((item) => ({
                    setId: item.setId,
                    itemId: item.id,
                    type: 'PAPER_RECEIVED',
                    version: item.printedVersion ?? item.version,
                    date,
                    userId: input.userId,
                    note,
                })),
            }),
        ])
        for (const setId of setIds) await this.recompute(setId)
        return { sets: setIds.size, items: items.length }
    }

    /**
     * Nhận bản giấy khách ký theo mã QR quét được (camera hoặc file scan) hoặc số in gõ tay (#123). Mỗi mã một kết quả:
     * - RECEIVED: ghi nhận đã nhận đúng bản đã in;
     * - OUTDATED: bản cũ — nội dung đã đổi sau lần in đó (vẫn ghi đã nhận bản cũ, tờ vẫn phải làm lại);
     * - DUPLICATE: bản này đã nhận trước đó; INTERNAL: bản lưu nội bộ; INACTIVE: chứng từ không còn phát sinh;
     * - NOT_FOUND / INVALID: không phải mã của hệ thống.
     */
    async receivePaperScans(input: { codes: string[]; date: string; userId: string; note?: string }) {
        const date = this.day(input.date)
        const parsed = input.codes.map((code) => ({ code, parsed: parsePaperCode(code) }))
        const seqs = [...new Set(parsed.flatMap((p) => (p.parsed ? [p.parsed.seq] : [])))]
        const events = seqs.length
            ? await this.prisma.documentCheckEvent.findMany({
                  where: { seq: { in: seqs }, type: 'PRINTED' },
                  include: { item: true, set: { select: { month: true, customer: { select: { code: true } } } } },
              })
            : []
        const bySeq = new Map(events.map((event) => [event.seq, event]))
        const seen = new Set<number>()
        const touched = new Set<string>()
        const results: PaperScanResult[] = []
        for (const { code, parsed: p } of parsed) {
            if (!p) {
                results.push({ code, result: 'INVALID', message: 'Không phải mã chứng từ của hệ thống.' })
                continue
            }
            const event = bySeq.get(p.seq)
            if (!event?.item) {
                results.push({ code, seq: p.seq, result: 'NOT_FOUND', message: `Không có lần in số #${p.seq}.` })
                continue
            }
            const item = event.item
            const base = {
                code,
                seq: p.seq,
                itemId: item.id,
                setId: item.setId,
                documentNo: item.documentNo,
                customerCode: event.set.customer.code,
                month: event.set.month.toISOString().slice(0, 7),
                printNo: event.printNo,
                version: event.version,
            }
            if (seen.has(p.seq)) {
                results.push({ ...base, result: 'DUPLICATE', message: 'Trùng trong lần quét này.' })
                continue
            }
            seen.add(p.seq)
            if (event.internal) {
                results.push({ ...base, result: 'INTERNAL', message: 'Bản lưu nội bộ, không phải bản gửi khách.' })
                continue
            }
            if (!item.active) {
                results.push({ ...base, result: 'INACTIVE', message: 'Chứng từ không còn phát sinh (đơn hủy / chuyển kỳ).' })
                continue
            }
            const version = event.version ?? item.version
            if (item.paperReceivedVersion != null && item.paperReceivedVersion >= version) {
                results.push({ ...base, result: 'DUPLICATE', message: `Đã nhận trước đó${item.paperReceivedAt ? ` ngày ${item.paperReceivedAt.toISOString().slice(0, 10).split('-').reverse().join('/')}` : ''}.` })
                continue
            }
            const outdated = version < item.version
            await this.prisma.$transaction([
                this.prisma.documentCheckItem.update({
                    where: { id: item.id },
                    data: { paperReceivedAt: date, paperReceivedVersion: version, paperReceivedById: input.userId },
                }),
                this.prisma.documentCheckSet.update({ where: { id: item.setId }, data: { receivedAt: date } }),
                this.prisma.documentCheckEvent.create({
                    data: {
                        setId: item.setId,
                        itemId: item.id,
                        type: 'PAPER_RECEIVED',
                        version,
                        date,
                        userId: input.userId,
                        note: input.note?.trim() || null,
                        meta: { via: p.manual ? 'MANUAL_CODE' : 'QR', printSeq: p.seq, printNo: event.printNo },
                    },
                }),
            ])
            touched.add(item.setId)
            results.push(
                outdated
                    ? { ...base, result: 'OUTDATED', message: `Bản cũ (bản ${version}); nội dung hiện là bản ${item.version} — cần gửi lại bản mới.` }
                    : {
                          ...base,
                          result: 'RECEIVED',
                          message: event.printNo != null && event.printNo < item.printCount ? `Bản in lần ${event.printNo} (đã in lại tới lần ${item.printCount}).` : undefined,
                      },
            )
        }
        for (const setId of touched) await this.recompute(setId)
        const count = (result: PaperScanResult['result']) => results.filter((r) => r.result === result).length
        return {
            results,
            summary: {
                received: count('RECEIVED'),
                outdated: count('OUTDATED'),
                duplicate: count('DUPLICATE'),
                internal: count('INTERNAL'),
                inactive: count('INACTIVE'),
                invalid: count('INVALID') + count('NOT_FOUND'),
            },
        }
    }

    /** Bỏ đánh dấu đã nhận (đánh nhầm), bắt buộc ghi lý do. */
    async undoReceived(input: { itemId: string; userId: string; note: string }) {
        if (!input.note?.trim()) throw new BadRequestException({ code: 'NOTE_REQUIRED', message: 'Ghi rõ lý do bỏ đánh dấu.' })
        const item = await this.prisma.documentCheckItem.findUnique({ where: { id: input.itemId } })
        if (!item?.paperReceivedAt) throw new NotFoundException({ code: 'NOT_RECEIVED', message: 'Tờ này chưa đánh dấu đã nhận.' })
        await this.prisma.$transaction([
            this.prisma.documentCheckItem.update({ where: { id: item.id }, data: { paperReceivedAt: null, paperReceivedVersion: null, paperReceivedById: null } }),
            this.prisma.documentCheckEvent.create({
                data: { setId: item.setId, itemId: item.id, type: 'UNDONE', userId: input.userId, note: input.note.trim(), meta: { undo: 'PAPER_RECEIVED' } },
            }),
        ])
        await this.recompute(item.setId)
    }

    /** Kế toán xác nhận bộ đủ / chưa đủ (vẫn giữ kết quả tự động); status = null là bỏ xác nhận. Luôn phải ghi chú. */
    async confirm(input: { setIds: string[]; status: 'COMPLETE' | 'INCOMPLETE' | null; note: string; userId: string }) {
        if (!input.note?.trim()) throw new BadRequestException({ code: 'NOTE_REQUIRED', message: 'Ghi chú lý do xác nhận.' })
        if (!input.setIds.length) throw new BadRequestException({ code: 'NOTHING_SELECTED', message: 'Chọn bộ chứng từ cần xác nhận.' })
        const now = new Date()
        await this.prisma.$transaction([
            this.prisma.documentCheckSet.updateMany({
                where: { id: { in: input.setIds } },
                data: {
                    accountantStatus: input.status,
                    accountantNote: input.status ? input.note.trim() : null,
                    accountantById: input.status ? input.userId : null,
                    accountantAt: input.status ? now : null,
                },
            }),
            this.prisma.documentCheckEvent.createMany({
                data: input.setIds.map((setId) => ({ setId, type: 'CONFIRMED', userId: input.userId, note: input.note.trim(), meta: { status: input.status } })),
            }),
        ])
        return { sets: input.setIds.length }
    }

    /** Một bộ: các tờ + lịch sử (ngăn chi tiết của màn Theo dõi chứng từ). */
    async detail(setId: string) {
        const set = await this.prisma.documentCheckSet.findUnique({
            where: { id: setId },
            include: {
                customer: { select: { id: true, code: true, name: true } },
                items: { orderBy: [{ kind: 'asc' }, { documentDate: 'asc' }, { documentNo: 'asc' }] },
                events: { orderBy: { at: 'desc' }, take: 300 },
            },
        })
        if (!set) throw new NotFoundException({ code: 'DOCUMENT_SET_NOT_FOUND', message: 'Không thấy bộ chứng từ.' })
        const users = await this.userNames([
            set.accountantById,
            ...set.items.flatMap((item) => [item.lastPrintedById, item.paperReceivedById]),
            ...set.events.map((event) => event.userId),
        ])
        const name = (id: string | null) => (id ? (users.get(id) ?? null) : null)
        return {
            ...set,
            accountantBy: name(set.accountantById),
            items: set.items.map((item) => ({ ...item, lastPrintedBy: name(item.lastPrintedById), paperReceivedBy: name(item.paperReceivedById) })),
            events: set.events.map((event) => ({ ...event, user: name(event.userId) })),
        }
    }

    // ---------- Nội bộ ----------

    private day(value: string) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) throw new BadRequestException({ code: 'DATE_INVALID', message: 'Ngày phải có dạng YYYY-MM-DD.' })
        return new Date(`${value}T00:00:00.000Z`)
    }

    async userNames(ids: (string | null)[]) {
        const unique = [...new Set(ids.filter((id): id is string => !!id))]
        if (!unique.length) return new Map<string, string>()
        const users = await this.prisma.user.findMany({
            where: { id: { in: unique } },
            select: { id: true, name: true, username: true, employee: { select: { fullName: true } } },
        })
        return new Map(users.map((user) => [user.id, user.employee?.fullName || user.name || user.username]))
    }
}
