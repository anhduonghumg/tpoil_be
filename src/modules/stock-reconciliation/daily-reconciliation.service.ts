import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { createHash, randomUUID } from 'crypto'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { SalesWarehouseScopeService, type ScopedActor } from '../sales/sales-warehouse-scope.service'
import { DailyDecisionDto, DailyImportDto, DailySessionQueryDto, DailySessionSearchDto } from './daily-reconciliation.dto'
import { dayKey, inspectReport, internalFingerprint, internalRowFingerprint, parseReport, reconcile, validatePeriod } from './daily-reconciliation.logic'
import type { Decision, ExternalRow, InternalRow, ResultRow } from './daily-reconciliation.logic'

type Payload = {
    options: DailyImportDto; activeImportId: string; rows: ExternalRow[]; warnings: string[]
    sourceWarehouse: string | null; internal: InternalRow[]; results: ResultRow[]
    decisions: Record<string, Decision>; history: { action: string; by: string; at: string; note?: string }[]
}
const meta = { warehouse: { select: { id: true, code: true, name: true } }, supplier: { select: { id: true, code: true, name: true } } } as const
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue
const counters = (results: ResultRow[]) => ({
    totalRows: results.length,
    matchedRows: results.filter(r => r.status === 'MATCHED').length,
    pendingRows: results.filter(r => !r.resolved).length,
})
@Injectable()
export class DailyReconciliationService {
    constructor(private readonly prisma: PrismaService, private readonly scope: SalesWarehouseScopeService) {}

    private assertCanAct(actor: ScopedActor, warehouseId: string) {
        this.scope.assertCanAct(actor, warehouseId)
    }

    async lookups(actor: ScopedActor) {
        const allowed = this.scope.allowedWarehouseIds(actor)
        const [warehouses, suppliers, products] = await Promise.all([
            this.prisma.warehouse.findMany({ where: allowed ? { id: { in: allowed } } : {}, select: { id: true, code: true, name: true }, orderBy: { name: 'asc' } }),
            this.prisma.party.findMany({ where: { purchaseOrders: { some: {} } }, select: { id: true, code: true, name: true }, orderBy: { name: 'asc' } }),
            this.prisma.product.findMany({ select: { id: true, code: true, name: true }, orderBy: { name: 'asc' } }),
        ])
        return { warehouses, suppliers, products, memory: await this.memory(allowed) }
    }
    /**
     * What users chose on recent imports, so the next daily file is prefilled: supplier/warehouse/basis
     * per file layout, our product per supplier product code, our warehouse per supplier depot code.
     */
    private async memory(allowed: string[] | null) {
        const imports = await this.prisma.dailyStockReconciliationImport.findMany({
            where: allowed ? { session: { warehouseId: { in: allowed } } } : {},
            select: { options: true, session: { select: { warehouseId: true, supplierId: true } } },
            orderBy: { createdAt: 'desc' }, take: 60,
        })
        const last: Record<string, { supplierId: string; warehouseId: string; basis: string }> = {}
        const productMapping: Record<string, string> = {}
        const warehouseBySource: Record<string, string> = {}
        for (const item of imports) {
            const o = item.options as Partial<DailyImportDto>
            if (o.template && !last[o.template]) last[o.template] = { ...item.session, basis: o.basis ?? 'ACTUAL' }
            for (const [code, productId] of Object.entries(o.productMapping ?? {})) productMapping[code] ??= productId
            if (o.sourceWarehouse) warehouseBySource[o.sourceWarehouse] ??= item.session.warehouseId
        }
        return { last, productMapping, warehouseBySource }
    }
    async list(actor: ScopedActor, query: DailySessionQueryDto = {}) {
        const allowed = this.scope.allowedWarehouseIds(actor)
        const { warehouseId, supplierId, dateFrom, dateTo } = query
        return this.prisma.dailyStockReconciliation.findMany({ where: { AND: [
                allowed ? { warehouseId: { in: allowed } } : {},
                { warehouseId, supplierId, dateFrom, dateTo },
            ] },
            select: { id: true, dateFrom: true, dateTo: true, mode: true, status: true, version: true, createdAt: true, updatedAt: true,
                totalRows: true, matchedRows: true, pendingRows: true, ...meta },
            orderBy: { createdAt: 'desc' }, take: 100 })
    }
    async search(actor: ScopedActor, query: DailySessionSearchDto) {
        if (query.from && query.to && query.from > query.to) throw new BadRequestException('Khoảng ngày không hợp lệ.')
        const allowed = this.scope.allowedWarehouseIds(actor)
        const keyword = query.keyword?.trim()
        const warehouse = query.warehouse?.trim()
        const supplier = query.supplier?.trim()
        const base: Prisma.DailyStockReconciliationWhereInput = {
            AND: [
                ...(allowed ? [{ warehouseId: { in: allowed } }] : []),
                ...(query.mode ? [{ mode: query.mode }] : []),
                ...(query.from ? [{ dateTo: { gte: query.from } }] : []),
                ...(query.to ? [{ dateFrom: { lte: query.to } }] : []),
                ...(warehouse ? [{ warehouse: { OR: [{ code: { contains: warehouse, mode: 'insensitive' as const } }, { name: { contains: warehouse, mode: 'insensitive' as const } }] } }] : []),
                ...(supplier ? [{ supplier: { OR: [{ code: { contains: supplier, mode: 'insensitive' as const } }, { name: { contains: supplier, mode: 'insensitive' as const } }] } }] : []),
                ...(keyword ? [{ OR: [
                    { warehouse: { code: { contains: keyword, mode: 'insensitive' as const } } },
                    { warehouse: { name: { contains: keyword, mode: 'insensitive' as const } } },
                    { supplier: { code: { contains: keyword, mode: 'insensitive' as const } } },
                    { supplier: { name: { contains: keyword, mode: 'insensitive' as const } } },
                ] }] : []),
            ],
        }
        const groups: Record<'TODO' | 'READY' | 'CLOSED' | 'ALL', Prisma.DailyStockReconciliationWhereInput> = {
            TODO: { status: 'DRAFT', pendingRows: { gt: 0 } },
            READY: { status: 'DRAFT', pendingRows: 0 },
            CLOSED: { status: 'CLOSED' },
            ALL: {},
        }
        const tab = query.tab ?? 'ALL'
        const where = { AND: [base, groups[tab]] }
        const [items, todo, ready, closed, all] = await this.prisma.$transaction([
            this.prisma.dailyStockReconciliation.findMany({ where, select: { id: true, dateFrom: true, dateTo: true, mode: true, status: true, version: true, createdAt: true, updatedAt: true, totalRows: true, matchedRows: true, pendingRows: true, ...meta }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
            ...(['TODO', 'READY', 'CLOSED', 'ALL'] as const).map((key) => this.prisma.dailyStockReconciliation.count({ where: { AND: [base, groups[key]] } })),
        ])
        const counts = { TODO: todo, READY: ready, CLOSED: closed, ALL: all }
        return { items, total: counts[tab], counts, page: query.page, pageSize: query.pageSize }
    }
    async detail(id: string, actor: ScopedActor) {
        const session = await this.prisma.dailyStockReconciliation.findUnique({ where: { id }, include: { ...meta,
            imports: { select: { id: true, fileName: true, checksum: true, createdAt: true }, orderBy: { createdAt: 'desc' } } } })
        if (!session) throw new NotFoundException('Không tìm thấy phiên đối chiếu.')
        this.assertCanAct(actor, session.warehouseId)
        return session
    }
    async source(id: string, fileId: string, actor: ScopedActor) {
        await this.detail(id, actor)
        const file = await this.prisma.dailyStockReconciliationImport.findFirst({ where: { id: fileId, sessionId: id } })
        if (!file) throw new NotFoundException('Không tìm thấy file.')
        return file
    }
    private async validate(dto: DailyImportDto, actor: ScopedActor) {
        this.assertCanAct(actor, dto.warehouseId)
        validatePeriod(dto.dateFrom, dto.dateTo)
        const ids = [...new Set(Object.values(dto.productMapping))]
        const [warehouse, supplier, count] = await Promise.all([
            this.prisma.warehouse.findUnique({ where: { id: dto.warehouseId }, select: { id: true } }),
            this.prisma.party.findUnique({ where: { id: dto.supplierId }, select: { id: true } }),
            this.prisma.product.count({ where: { id: { in: ids } } }),
        ])
        if (!warehouse || !supplier || count !== ids.length) throw new BadRequestException('Kho, NCC hoặc mặt hàng không tồn tại.')
    }
    inspect(buffer: Buffer, fileName: string) {
        return inspectReport(buffer, fileName, dayKey(new Date()))
    }
    private async parse(buffer: Buffer, dto: DailyImportDto, actor: ScopedActor) {
        await this.validate(dto, actor)
        const report = parseReport(buffer, dto)
        if (!report.rows.some(r => r.date >= dto.dateFrom && r.date <= dto.dateTo)) {
            throw new BadRequestException('File không có dòng nào trong ngày đã chọn.')
        }
        return report
    }
    /** Read-only snapshot: does not call any posting, allocation, or inventory writer. */
    async snapshot(dto: DailyImportDto, db: Prisma.TransactionClient = this.prisma): Promise<InternalRow[]> {
        const start = new Date(`${dto.dateFrom}T00:00:00+07:00`)
        const end = new Date(new Date(`${dto.dateTo}T00:00:00+07:00`).getTime() + 86400_000)
        const productIds = [...new Set(Object.values(dto.productMapping))]
        if (!productIds.length) return []
        if (dto.mode === 'NCC') {
            const lines = await db.goodsReceiptLine.findMany({
                where: { productId: { in: productIds }, goodsReceipt: { warehouseId: dto.warehouseId,
                    supplierCustomerId: dto.supplierId, status: { in: ['CONFIRMED', 'VOID'] }, receiptDate: { gte: start, lt: end } } },
                include: { product: true, purchaseOrderLine: { include: { purchaseOrder: true } },
                    goodsReceipt: { include: { purchaseOrder: true, vehicle: true } }, lot: true },
                orderBy: { id: 'asc' }, take: 10001,
            })
            if (lines.length > 10000) throw new BadRequestException('Quá nhiều chứng từ, hãy thu hẹp kỳ.')
            return lines.map(l => ({ key: `receipt:${l.id}`, date: dayKey(l.goodsReceipt.receiptDate), productId: l.productId,
                productName: l.product.name, receiptNo: l.goodsReceipt.receiptNo,
                orderNo: l.purchaseOrderLine?.purchaseOrder.orderNo || l.goodsReceipt.purchaseOrder?.orderNo || '',
                plate: l.goodsReceipt.vehicle?.licensePlate || '',
                releaseCode: l.lot?.releaseCode || l.purchaseOrderLine?.purchaseOrder.releaseCode || l.goodsReceipt.purchaseOrder?.releaseCode || null,
                actualQty: l.actualQty.toString(), v15Qty: l.v15Qty?.toString() ?? null, cancelled: l.goodsReceipt.status === 'VOID' }))
        }
        const lines = await db.salesDeliveryLine.findMany({
            where: { orderLine: { productId: { in: productIds } },
                lotAllocations: { some: { lot: { supplierPartyId: dto.supplierId } } },
                delivery: { warehouseId: dto.warehouseId, status: { in: ['POSTED', 'VOIDED'] }, revisedBy: null, OR: [
                    { deliveredAt: { gte: start, lt: end } }, { deliveredAt: null, confirmedAt: { gte: start, lt: end } },
                ] } },
            include: { orderLine: { include: { product: true } }, delivery: { include: { salesOrder: true } },
                lotAllocations: { where: { lot: { supplierPartyId: dto.supplierId } }, include: { lot: true }, orderBy: { id: 'asc' } } },
            orderBy: { id: 'asc' }, take: 10001,
        })
        if (lines.length > 10000) throw new BadRequestException('Quá nhiều chứng từ, hãy thu hẹp kỳ.')
        return lines.map(l => {
            const allocations = l.lotAllocations
            const codes = [...new Set(allocations.map(a => a.lot.releaseCode))]
            const sum = (field: 'actualQty' | 'v15Qty') => allocations.every(a => a[field] !== null)
                ? allocations.reduce((n, a) => n.plus(a[field]!), new Prisma.Decimal(0)).toString() : null
            return { key: `issue:${l.id}`, date: dayKey(l.delivery.deliveredAt || l.delivery.confirmedAt!),
                productId: l.orderLine.productId, productName: l.orderLine.product.name,
                receiptNo: l.delivery.issueDocNo || '', orderNo: l.delivery.salesOrder.orderNo,
                plate: l.delivery.vehiclePlate || '', releaseCode: codes.length === 1 ? codes[0] : null,
                actualQty: sum('actualQty'), v15Qty: sum('v15Qty'), cancelled: l.delivery.status === 'VOIDED' }
        })
    }
    async save(buffer: Buffer, fileName: string, dto: DailyImportDto, actor: ScopedActor, id?: string) {
        const report = await this.parse(buffer, dto, actor)
        const checksum = createHash('sha256').update(buffer).digest('hex')
        const sessionId = await this.prisma.$transaction(async tx => {
            let history: Payload['history'] = []
            let sessionId = id || randomUUID()
            if (id) {
                const session = await tx.dailyStockReconciliation.findUnique({ where: { id } })
                if (!session) throw new NotFoundException('Không tìm thấy phiên đối chiếu.')
                this.assertCanAct(actor, session.warehouseId)
                if (session.warehouseId !== dto.warehouseId || session.supplierId !== dto.supplierId || session.dateFrom !== dto.dateFrom ||
                    session.dateTo !== dto.dateTo || session.mode !== dto.mode) throw new BadRequestException('Không đổi phạm vi của phiên đã tạo.')
                if (!dto.version) throw new ConflictException('Thiếu phiên bản. Hãy tải lại.')
                await this.claim(tx, id, dto.version)
                history = (session.payload as unknown as Payload).history
            } else {
                const duplicate = await tx.dailyStockReconciliation.findUnique({ where: { warehouseId_supplierId_dateFrom_dateTo_mode: {
                    warehouseId: dto.warehouseId, supplierId: dto.supplierId, dateFrom: dto.dateFrom, dateTo: dto.dateTo, mode: dto.mode } }, select: { id: true } })
                if (duplicate) throw new ConflictException('Đã có phiên cùng kho, NCC, kỳ và mã. Mở phiên đó và bấm "Thay file".')
                await tx.dailyStockReconciliation.create({ data: { id: sessionId, warehouseId: dto.warehouseId, supplierId: dto.supplierId,
                    dateFrom: dto.dateFrom, dateTo: dto.dateTo, mode: dto.mode, payload: {}, createdById: actor.userId } })
            }
            const existing = await tx.dailyStockReconciliationImport.findUnique({ where: { sessionId_checksum: { sessionId, checksum } } })
            const file = existing || await tx.dailyStockReconciliationImport.create({ data: { sessionId, checksum, fileName,
                source: new Uint8Array(buffer), options: json(dto), createdById: actor.userId } })
            const internal = await this.snapshot(dto, tx)
            const payload: Payload = { options: dto, activeImportId: file.id, rows: report.rows, warnings: report.warnings,
                sourceWarehouse: report.sourceWarehouse, internal, results: reconcile(report.rows, internal, dto), decisions: {},
                history: [...history, { action: id ? 'REIMPORT' : 'IMPORT', by: actor.userId!, at: new Date().toISOString() }] }
            await tx.dailyStockReconciliation.update({ where: { id: sessionId }, data: { payload: json(payload), ...counters(payload.results) } })
            return sessionId
        }, { timeout: 20000 })
        return this.detail(sessionId, actor)
    }
    private async claim(tx: Prisma.TransactionClient, id: string, version: number) {
        const updated = await tx.dailyStockReconciliation.updateMany({ where: { id, version, status: 'DRAFT' }, data: { version: { increment: 1 } } })
        if (!updated.count) throw new ConflictException('Phiên đã chốt hoặc đã thay đổi. Hãy tải lại dữ liệu.')
    }
    /**
     * A decision survives a refresh only when every internal document it could have relied on
     * (old and new candidates, the chosen document) is unchanged; anything else must be re-confirmed.
     */
    private keepUnaffected(p: Payload, current: InternalRow[]): Record<string, Decision> {
        const before = new Map(p.internal.map(r => [r.key, internalRowFingerprint(r)]))
        const after = new Map(current.map(r => [r.key, internalRowFingerprint(r)]))
        const same = (key: string) => before.has(key) && before.get(key) === after.get(key)
        const oldCandidates = new Map(p.results.map(r => [r.key, r.candidates]))
        const newCandidates = new Map(reconcile(p.rows, current, p.options).map(r => [r.key, r.candidates]))
        return Object.fromEntries(Object.entries(p.decisions).filter(([key, decision]) => {
            if (key.startsWith('internal:')) return same(key.slice('internal:'.length))
            const touched = [...(oldCandidates.get(key) ?? []), ...(newCandidates.get(key) ?? []),
                ...(decision.internalKey ? [decision.internalKey] : [])]
            return touched.every(same)
        }))
    }
    /**
     * Deletes a session and its stored files. Only sessions still being worked on: a closed
     * reconciliation is the day's record. Nothing in inventory depends on sessions.
     */
    async remove(id: string, actor: ScopedActor) {
        await this.prisma.$transaction(async tx => {
            const session = await tx.dailyStockReconciliation.findUnique({ where: { id }, select: { warehouseId: true, status: true } })
            if (!session) throw new NotFoundException('Không tìm thấy phiên đối chiếu.')
            this.assertCanAct(actor, session.warehouseId)
            if (session.status !== 'DRAFT') throw new BadRequestException('Phiên đã chốt, không xóa được.')
            await tx.dailyStockReconciliationImport.deleteMany({ where: { sessionId: id } })
            // Status guard in the delete itself so a concurrent close wins over the delete.
            const deleted = await tx.dailyStockReconciliation.deleteMany({ where: { id, status: 'DRAFT' } })
            if (!deleted.count) throw new ConflictException('Phiên vừa được chốt, không xóa được.')
        })
        return { id }
    }
    async mutate(id: string, version: number, actor: ScopedActor, action: 'REFRESH' | 'CLOSE' | 'DECIDE', dto?: DailyDecisionDto) {
        await this.prisma.$transaction(async tx => {
            const session = await tx.dailyStockReconciliation.findUnique({ where: { id } })
            if (!session) throw new NotFoundException('Không tìm thấy phiên đối chiếu.')
            this.assertCanAct(actor, session.warehouseId)
            await this.claim(tx, id, version)
            const p = session.payload as unknown as Payload
            const current = await this.snapshot(p.options, tx)
            if (action !== 'REFRESH' && internalFingerprint(current) !== internalFingerprint(p.internal)) {
                throw new ConflictException('Chứng từ nội bộ đã đổi. Bấm "Làm mới chứng từ" rồi xác nhận lại.')
            }
            if (action === 'REFRESH') {
                p.decisions = this.keepUnaffected(p, current)
                p.internal = current
            }
            if (dto) {
                if (!dto.note.trim()) throw new BadRequestException('Nhập lý do xác nhận/ghép chứng từ.')
                const result = p.results.find(r => r.key === dto.key)
                if (!result) throw new BadRequestException('Dòng không thuộc phiên đối chiếu.')
                if (dto.internalKey) {
                    const i = p.internal.find(r => r.key === dto.internalKey)
                    const e = result.external
                    if (!i || !e || i.productId !== p.options.productMapping[e.productCode] || i.date !== e.date) {
                        throw new BadRequestException('Chỉ ghép chứng từ cùng ngày và mặt hàng trong phạm vi phiên.')
                    }
                }
                p.decisions[dto.key] = { internalKey: dto.internalKey, accepted: dto.accepted, note: dto.note.trim(), by: actor.userId!, at: new Date().toISOString() }
            }
            p.results = reconcile(p.rows, p.internal, p.options, p.decisions)
            if (action === 'CLOSE' && p.results.some(r => !r.resolved)) throw new BadRequestException('Còn dòng chưa đối chiếu hoặc chưa giải trình.')
            p.history.push({ action, by: actor.userId!, at: new Date().toISOString(), ...(dto ? { note: `${dto.key}: ${dto.note}` } : {}) })
            await tx.dailyStockReconciliation.update({ where: { id }, data: { payload: json(p), ...counters(p.results),
                ...(action === 'CLOSE' ? { status: 'CLOSED', closedAt: new Date(), closedById: actor.userId } : {}) } })
        }, { timeout: 20000 })
        return this.detail(id, actor)
    }
}
