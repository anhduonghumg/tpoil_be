import { BadRequestException, ConflictException, Injectable } from '@nestjs/common'
import {
    ExpectedSupplyStatus,
    InventoryPostingKind,
    Prisma,
    RestrictionEventType,
    SalesOrderSupplySource,
    SupplierInvoiceStatus,
} from '@prisma/client'
import { InventoryCoreService } from './inventory-core.service'
import { SalesOrderStatusService } from 'src/modules/sales/sales-order-status.service'

@Injectable()
export class GoodsReceiptPostingService {
    constructor(private readonly inventory: InventoryCoreService) {}

    private async internalOwnerPartyId(tx: Prisma.TransactionClient, warehouseId: string) {
        const warehouse = await tx.warehouse.findUnique({
            where: { id: warehouseId },
            select: { legalEntity: { select: { partyId: true } } },
        })
        if (!warehouse) throw new BadRequestException({ code: 'WAREHOUSE_NOT_FOUND' })
        return warehouse.legalEntity.partyId
    }

    async postSingleLineReceipt(args: {
        tx: Prisma.TransactionClient
        goodsReceiptId: string
        warehouseId: string
        productId: string
        purchaseOrderLineId?: string | null
        actualQty: Prisma.Decimal | number | string
        v15Qty?: Prisma.Decimal | number | string | null
        temperatureC?: Prisma.Decimal | number | string | null
        density?: Prisma.Decimal | number | string | null
        effectiveAt: Date
        actorId?: string | null
        ownerPartyId?: string | null
        supplierPartyId?: string | null
        releaseCode?: SalesOrderSupplySource | null
        /**
         * Mặc định hàng vừa nhập bị giữ tới khi có hóa đơn NCC. Rút lô thương mại chỉ
         * được phép trên phần đã có hóa đơn nên không giữ lại lần nữa.
         */
        awaitingSupplierInvoice?: boolean
        /**
         * Kho duyệt nhập theo kiểu "được bán, chưa được xuất" (TERM): hàng nằm ở Chờ mở xuất
         * tới khi quản lý kho bấm Mở xuất. Hóa đơn NCC không mở được phần này.
         */
        holdForIssueRelease?: boolean
    }) {
        const ownerPartyId =
            args.ownerPartyId ?? (await this.internalOwnerPartyId(args.tx, args.warehouseId))
        // Mọi đường ghi tồn đều đánh dấu phiếu đã vào tồn (phiếu TERM CONFIRMED có thể chưa vào tồn).
        const receipt = await args.tx.goodsReceipt.update({
            where: { id: args.goodsReceiptId },
            data: { stockPostedAt: new Date() },
            select: {
                receiptNo: true,
                purchaseOrder: { select: { supplierCustomerId: true, releaseCode: true } },
            },
        })
        const purchaseSource = args.purchaseOrderLineId
            ? await args.tx.purchaseOrderLine.findUnique({
                  where: { id: args.purchaseOrderLineId },
                  select: {
                      purchaseOrder: { select: { supplierCustomerId: true, releaseCode: true } },
                  },
              })
            : null
        const supplierPartyId =
            args.supplierPartyId ??
            purchaseSource?.purchaseOrder.supplierCustomerId ??
            receipt.purchaseOrder?.supplierCustomerId ??
            null
        const releaseCode =
            args.releaseCode ??
            purchaseSource?.purchaseOrder.releaseCode ??
            receipt.purchaseOrder?.releaseCode ??
            null
        const line = await args.tx.goodsReceiptLine.upsert({
            where: { goodsReceiptId_lineNo: { goodsReceiptId: args.goodsReceiptId, lineNo: 1 } },
            create: {
                goodsReceiptId: args.goodsReceiptId,
                lineNo: 1,
                purchaseOrderLineId: args.purchaseOrderLineId ?? null,
                productId: args.productId,
                ownerPartyId,
                actualQty: args.actualQty,
                v15Qty: args.v15Qty ?? null,
                temperatureC: args.temperatureC ?? null,
                density: args.density ?? null,
            },
            update: {},
        })
        const lot = await args.tx.inventoryLot.upsert({
            where: { receiptLineId: line.id },
            create: {
                lotNo: `${receipt.receiptNo}-${String(line.lineNo).padStart(3, '0')}`,
                receiptLineId: line.id,
                productId: line.productId,
                originOwnerPartyId: line.ownerPartyId,
                supplierPartyId,
                receivedActualQty: line.actualQty,
                receivedV15Qty: line.v15Qty,
                receivedAt: args.effectiveAt,
                releaseCode,
            },
            update: {
                ...(supplierPartyId ? { supplierPartyId } : {}),
                ...(releaseCode ? { releaseCode } : {}),
            },
        })

        const posting = await this.inventory.post(args.tx, {
            postingNo: `GR-${receipt.receiptNo}`,
            kind: InventoryPostingKind.RECEIPT,
            idempotencyKey: `goods-receipt:${args.goodsReceiptId}:post`,
            effectiveAt: args.effectiveAt,
            postedById: args.actorId,
            source: { goodsReceiptId: args.goodsReceiptId },
            lines: [
                {
                    warehouseId: args.warehouseId,
                    productId: line.productId,
                    ownerPartyId: line.ownerPartyId,
                    inventoryLotId: lot.id,
                    actualQtyDelta: line.actualQty,
                    v15QtyDelta: line.v15Qty,
                },
            ],
        })

        const holdForIssueRelease = args.holdForIssueRelease ?? false
        const awaitingSupplierInvoice = !holdForIssueRelease && (args.awaitingSupplierInvoice ?? true)
        const holdReason = holdForIssueRelease
            ? 'AWAITING_ISSUE_RELEASE'
            : awaitingSupplierInvoice
              ? 'AWAITING_SUPPLIER_INVOICE'
              : null
        let pending = holdReason
            ? await args.tx.inventoryPendingRelease.findFirst({
                  where: { goodsReceiptLineId: line.id, status: { notIn: ['RELEASED', 'CANCELLED'] } },
              })
            : null
        if (holdReason && !pending) {
            pending = await args.tx.inventoryPendingRelease.create({
                data: {
                    pendingNo: `GR-PENDING-${line.id}`,
                    warehouseId: args.warehouseId,
                    productId: line.productId,
                    ownerPartyId: line.ownerPartyId,
                    inventoryLotId: lot.id,
                    goodsReceiptLineId: line.id,
                    reasonCode: holdReason,
                    originalActualQty: line.actualQty,
                    originalV15Qty: line.v15Qty,
                    activeActualQty: 0,
                    activeV15Qty: line.v15Qty == null ? null : 0,
                },
            })
            await this.inventory.changeRestriction(args.tx, {
                kind: 'PENDING_RELEASE',
                restrictionId: pending.id,
                type: RestrictionEventType.ACTIVATE,
                actualQty: line.actualQty,
                v15Qty: line.v15Qty,
                idempotencyKey: `goods-receipt:${args.goodsReceiptId}:pending`,
                occurredAt: args.effectiveAt,
                actorId: args.actorId,
                reason: holdForIssueRelease
                    ? 'Chờ mở xuất: kho duyệt nhập được bán, chưa được xuất'
                    : 'Chờ mở xuất: chờ hóa đơn/chứng từ nhà cung cấp',
            })
        }

        await this.allocateExpectedSupply(args.tx, line.id)
        return { posting, line, lot, pending }
    }

    private async allocateExpectedSupply(tx: Prisma.TransactionClient, receiptLineId: string) {
        const line = await tx.goodsReceiptLine.findUniqueOrThrow({
            where: { id: receiptLineId },
            include: { goodsReceipt: { select: { warehouseId: true } } },
        })
        const existing = await tx.expectedSupplyAllocation.findMany({
            where: { receiptLineId },
            select: { actualQty: true },
        })
        let remaining = new Prisma.Decimal(line.actualQty).minus(
            existing.reduce((sum, item) => sum.plus(item.actualQty), new Prisma.Decimal(0)),
        )
        if (remaining.lessThanOrEqualTo(0)) return

        const supplies = await tx.expectedSupply.findMany({
            where: {
                warehouseId: line.goodsReceipt.warehouseId,
                productId: line.productId,
                ownerPartyId: line.ownerPartyId,
                status: { in: [ExpectedSupplyStatus.OPEN, ExpectedSupplyStatus.PARTIALLY_FULFILLED] },
                ...(line.purchaseOrderLineId ? { purchaseOrderLineId: line.purchaseOrderLineId } : {}),
            },
            orderBy: [{ expectedAt: 'asc' }, { expectedNo: 'asc' }],
        })
        for (const supply of supplies) {
            if (remaining.lessThanOrEqualTo(0)) break
            const openQty = new Prisma.Decimal(supply.expectedActualQty).minus(supply.fulfilledActualQty)
            const allocatedQty = Prisma.Decimal.min(openQty, remaining)
            if (allocatedQty.lessThanOrEqualTo(0)) continue
            await tx.expectedSupplyAllocation.create({
                data: {
                    expectedSupplyId: supply.id,
                    receiptLineId,
                    actualQty: allocatedQty,
                    idempotencyKey: `expected:${supply.id}:receipt-line:${receiptLineId}`,
                },
            })
            const fulfilledActualQty = new Prisma.Decimal(supply.fulfilledActualQty).plus(allocatedQty)
            await tx.expectedSupply.update({
                where: { id: supply.id },
                data: {
                    fulfilledActualQty,
                    status: fulfilledActualQty.equals(supply.expectedActualQty)
                        ? ExpectedSupplyStatus.FULFILLED
                        : ExpectedSupplyStatus.PARTIALLY_FULFILLED,
                    version: { increment: 1 },
                },
            })
            remaining = remaining.minus(allocatedQty)
        }
    }

    /** Sửa số thực nhận đã ghi kho bằng bút chênh lệch, giữ lịch sử nhập/xuất gốc. */
    async correctReceiptActualQty(tx: Prisma.TransactionClient, args: { goodsReceiptId: string; actualQty: number; revision: number }) {
        const receipt = await tx.goodsReceipt.findUniqueOrThrow({
            where: { id: args.goodsReceiptId }, include: { lines: { include: { lot: true } } },
        })
        const line = receipt.lines[0]
        if (!line?.lot || receipt.lines.length !== 1) throw new BadRequestException('TERM_RECEIPT_STOCK_LOT_REQUIRED')
        const delta = new Prisma.Decimal(args.actualQty).minus(line.actualQty)
        if (delta.isZero()) return
        const occurredAt = new Date()
        const key = `goods-receipt:${receipt.id}:correction:${args.revision}`
        const pending = await tx.inventoryPendingRelease.findMany({ where: { goodsReceiptLineId: line.id, activeActualQty: { gt: 0 }, status: { in: ['ACTIVE', 'PARTIALLY_RELEASED'] } } })
        // Giảm lượng đang chờ mở xuất trước khi giảm tồn; phần đã giữ/xuất vẫn được core kiểm tra.
        let release = delta.isNegative() ? delta.negated() : new Prisma.Decimal(0)
        for (const hold of pending) {
            const qty = Prisma.Decimal.min(release, hold.activeActualQty)
            if (!qty.greaterThan(0)) continue
            await this.inventory.changeRestriction(tx, { kind: 'PENDING_RELEASE', restrictionId: hold.id, type: RestrictionEventType.RELEASE, actualQty: qty, v15Qty: 0, idempotencyKey: `${key}:release:${hold.id}`, occurredAt, reason: 'Điều chỉnh số thực nhận lên bồn' })
            await tx.inventoryPendingRelease.update({ where: { id: hold.id }, data: { originalActualQty: { decrement: qty } } })
            release = release.minus(qty)
        }
        const adjustment = await tx.stockAdjustment.create({
            data: {
                adjustmentNo: `DC-${receipt.receiptNo}-${args.revision}`, warehouseId: receipt.warehouseId, status: 'POSTED',
                reasonCode: `TERM_RECEIPT_CORRECTION:${receipt.id}`, effectiveAt: occurredAt,
                lines: { create: { lineNo: 1, productId: line.productId, ownerPartyId: line.ownerPartyId, inventoryLotId: line.lot.id, actualQtyDelta: delta, v15QtyDelta: 0, explanation: `Sửa thực tế lên bồn ${receipt.receiptNo}: ${line.actualQty} → ${args.actualQty} L` } },
            },
        })
        await this.inventory.post(tx, {
            postingNo: adjustment.adjustmentNo, kind: InventoryPostingKind.ADJUSTMENT, idempotencyKey: key, effectiveAt: occurredAt,
            source: { stockAdjustmentId: adjustment.id },
            lines: [{ warehouseId: receipt.warehouseId, productId: line.productId, ownerPartyId: line.ownerPartyId, inventoryLotId: line.lot.id, actualQtyDelta: delta, v15QtyDelta: 0 }],
        })
        if (delta.greaterThan(0) && pending.length) {
            const hold = pending[0]
            await tx.inventoryPendingRelease.update({ where: { id: hold.id }, data: { originalActualQty: { increment: delta } } })
            await this.inventory.changeRestriction(tx, { kind: 'PENDING_RELEASE', restrictionId: hold.id, type: RestrictionEventType.ACTIVATE, actualQty: delta, v15Qty: 0, idempotencyKey: `${key}:hold`, occurredAt, reason: 'Điều chỉnh tăng số thực nhận lên bồn' })
        }
        const layer = await tx.inventoryCostLayer.findUnique({ where: { inventoryLotId_ownerPartyId: { inventoryLotId: line.lot.id, ownerPartyId: line.ownerPartyId } } })
        if (layer) {
            const remaining = layer.remainingActualQty.plus(delta)
            if (remaining.isNegative()) throw new ConflictException({ code: 'RECEIPT_CORRECTION_EXCEEDS_REMAINING_STOCK', message: 'Số giảm vượt lượng còn tồn của lô. Kiểm tra các phiếu đã xuất trước khi sửa.' })
            const unit = layer.remainingActualQty.isZero() ? new Prisma.Decimal(0) : layer.remainingValue.div(layer.remainingActualQty)
            const value = delta.mul(unit)
            await tx.costLayerEntry.create({ data: { costLayerId: layer.id, type: 'REVALUATION', actualQtyDelta: delta, valueDelta: value, idempotencyKey: `${key}:cost`, effectiveAt: occurredAt } })
            await tx.inventoryCostLayer.update({ where: { id: layer.id }, data: { originalActualQty: { increment: delta }, remainingActualQty: remaining, remainingValue: { increment: value }, status: remaining.isZero() ? 'CLOSED' : 'OPEN', version: { increment: 1 } } })
        }
        await tx.inventoryLot.update({ where: { id: line.lot.id }, data: { receivedActualQty: new Prisma.Decimal(args.actualQty) } })
        await tx.goodsReceiptLine.update({ where: { id: line.id }, data: { actualQty: new Prisma.Decimal(args.actualQty) } })
        // Phân bổ dự kiến là lịch sử chỉ ghi thêm. Chỉ cập nhật phần đã đáp ứng còn hiệu lực,
        // không xóa/sửa bản phân bổ gốc khi điều chỉnh số đo thực nhận.
        const allocations = await tx.expectedSupplyAllocation.findMany({ where: { receiptLineId: line.id }, orderBy: { createdAt: 'asc' } })
        let previousRemaining = new Prisma.Decimal(line.actualQty)
        let nextRemaining = new Prisma.Decimal(args.actualQty)
        for (const allocation of allocations) {
            const previous = Prisma.Decimal.min(previousRemaining, allocation.actualQty)
            const next = Prisma.Decimal.min(nextRemaining, allocation.actualQty)
            const change = next.minus(previous)
            previousRemaining = previousRemaining.minus(previous)
            nextRemaining = nextRemaining.minus(next)
            if (change.isZero()) continue
            const supply = await tx.expectedSupply.findUniqueOrThrow({ where: { id: allocation.expectedSupplyId } })
            const fulfilled = supply.fulfilledActualQty.plus(change)
            await tx.expectedSupply.update({ where: { id: supply.id }, data: { fulfilledActualQty: fulfilled,
                status: supply.status === ExpectedSupplyStatus.CANCELLED ? supply.status : fulfilled.greaterThanOrEqualTo(supply.expectedActualQty) ? ExpectedSupplyStatus.FULFILLED : fulfilled.greaterThan(0) ? ExpectedSupplyStatus.PARTIALLY_FULFILLED : ExpectedSupplyStatus.OPEN,
                version: { increment: 1 },
            } })
        }
    }

    /**
     * Hàng chờ hóa đơn của một phiếu nhập chỉ được mở bán đúng bằng lượng mà các hóa đơn NCC
     * CÒN HIỆU LỰC đã phủ, tính theo từng dòng nhận. Nhận 100, hóa đơn 60 thì mở 60.
     *
     * "Đã mở vì hóa đơn" đọc từ chính lịch sử sự kiện (khóa `…:invoice-…`), nên phần đã nhả
     * vì lý do khác — đơn đối ứng lấy hàng, đảo phiếu nhập — không bị tính nhầm và không bị
     * khóa lại khi hủy hóa đơn. Mỗi lần ghi sổ/hủy mang mã hóa đơn trong khóa chống lặp:
     * khóa cố định theo phiếu nhập làm hóa đơn thứ hai trở đi không còn tác dụng.
     */
    private async pendingInvoiceGaps(tx: Prisma.TransactionClient, goodsReceiptId: string) {
        const keyPrefix = `goods-receipt:${goodsReceiptId}:invoice-`
        const restrictions = await tx.inventoryPendingRelease.findMany({
            where: {
                receiptLine: { goodsReceiptId },
                reasonCode: 'AWAITING_SUPPLIER_INVOICE',
            },
            include: { events: { where: { idempotencyKey: { startsWith: keyPrefix } } } },
        })
        const gaps: Array<{
            restriction: (typeof restrictions)[number]
            /** > 0: hóa đơn phủ nhiều hơn phần đã mở; < 0: đã mở nhiều hơn hóa đơn còn hiệu lực. */
            gap: Prisma.Decimal
        }> = []
        for (const restriction of restrictions) {
            if (!restriction.goodsReceiptLineId) continue
            const invoiced = await tx.supplierInvoiceLine.aggregate({
                where: {
                    receiptLineId: restriction.goodsReceiptLineId,
                    invoice: { status: SupplierInvoiceStatus.POSTED },
                },
                _sum: { actualQty: true },
            })
            const coveredQty = Prisma.Decimal.min(
                new Prisma.Decimal(invoiced._sum.actualQty ?? 0),
                restriction.originalActualQty,
            )
            const releasedByInvoice = restriction.events.reduce(
                (sum, event) =>
                    event.type === RestrictionEventType.ACTIVATE
                        ? sum.minus(event.actualQty)
                        : sum.plus(event.actualQty),
                new Prisma.Decimal(0),
            )
            gaps.push({ restriction, gap: coveredQty.minus(releasedByInvoice) })
        }
        return gaps
    }

    async releasePendingForInvoice(
        tx: Prisma.TransactionClient,
        args: { goodsReceiptId: string; supplierInvoiceId: string; occurredAt: Date; actorId?: string | null },
    ) {
        for (const { restriction, gap } of await this.pendingInvoiceGaps(tx, args.goodsReceiptId)) {
            const active = new Prisma.Decimal(restriction.activeActualQty)
            const releaseQty = Prisma.Decimal.min(gap, active)
            if (!releaseQty.greaterThan(0)) continue
            // V15 đi theo tỷ lệ; lần nhả cuối lấy trọn phần còn lại để không sót số lẻ.
            const releaseV15 =
                restriction.activeV15Qty == null
                    ? null
                    : releaseQty.equals(active)
                      ? restriction.activeV15Qty
                      : Prisma.Decimal.min(
                            new Prisma.Decimal(restriction.originalV15Qty ?? 0)
                                .mul(releaseQty)
                                .div(restriction.originalActualQty)
                                .toDecimalPlaces(6),
                            restriction.activeV15Qty,
                        )
            await this.inventory.changeRestriction(tx, {
                kind: 'PENDING_RELEASE',
                restrictionId: restriction.id,
                type: RestrictionEventType.RELEASE,
                actualQty: releaseQty,
                v15Qty: releaseV15,
                idempotencyKey: `goods-receipt:${args.goodsReceiptId}:invoice-release:${restriction.id}:${args.supplierInvoiceId}`,
                occurredAt: args.occurredAt,
                actorId: args.actorId,
                reason: 'Đã nhận và post hóa đơn nhà cung cấp',
            })
        }
    }

    /**
     * Mở xuất cả phiếu: nhả mọi phần chờ mở xuất của phiếu nhập. Hàng TERM nhập trước khi có
     * bước chọn trạng thái còn treo "chờ hóa đơn NCC" cũng được mở ở đây (TERM không chờ HĐ NCC).
     */
    async releaseIssueHold(
        tx: Prisma.TransactionClient,
        args: { goodsReceiptId: string; includeSupplierInvoiceHold: boolean; occurredAt: Date; actorId?: string | null },
    ) {
        const restrictions = await tx.inventoryPendingRelease.findMany({
            where: {
                receiptLine: { goodsReceiptId: args.goodsReceiptId },
                status: { in: ['ACTIVE', 'PARTIALLY_RELEASED'] },
                activeActualQty: { gt: 0 },
                reasonCode: {
                    in: args.includeSupplierInvoiceHold
                        ? ['AWAITING_ISSUE_RELEASE', 'AWAITING_SUPPLIER_INVOICE']
                        : ['AWAITING_ISSUE_RELEASE'],
                },
            },
        })
        let releasedQty = new Prisma.Decimal(0)
        for (const restriction of restrictions) {
            await this.inventory.changeRestriction(tx, {
                kind: 'PENDING_RELEASE',
                restrictionId: restriction.id,
                type: RestrictionEventType.RELEASE,
                actualQty: restriction.activeActualQty,
                v15Qty: restriction.activeV15Qty,
                idempotencyKey: `goods-receipt:${args.goodsReceiptId}:issue-release:${restriction.id}`,
                occurredAt: args.occurredAt,
                actorId: args.actorId,
                reason: 'Quản lý kho mở xuất: hàng đã về thật',
            })
            releasedQty = releasedQty.plus(restriction.activeActualQty)
        }
        return { releasedQty }
    }

    /**
     * Đảo phiếu nhập thì phần tồn dự kiến mà phiếu đó đã đáp ứng phải mở lại. Để nguyên thì
     * nguồn dự kiến vẫn báo "đã về" cho lượng hàng không còn trong kho.
     */
    private async releaseExpectedSupplyAllocations(tx: Prisma.TransactionClient, goodsReceiptId: string) {
        const allocations = await tx.expectedSupplyAllocation.findMany({
            where: { receiptLine: { goodsReceiptId } },
            select: { id: true, expectedSupplyId: true, receiptLineId: true, actualQty: true, receiptLine: { select: { actualQty: true } } },
            orderBy: { createdAt: 'asc' },
        })
        const remainingByLine = new Map<string, Prisma.Decimal>()
        for (const allocation of allocations) {
            const lineId = allocation.receiptLineId ?? allocation.id
            const remaining = remainingByLine.get(lineId) ?? new Prisma.Decimal(allocation.receiptLine?.actualQty ?? allocation.actualQty)
            const contribution = Prisma.Decimal.min(remaining, allocation.actualQty)
            remainingByLine.set(lineId, remaining.minus(contribution))
            // Đọc lại từng lần: nhiều phân bổ có thể cùng trỏ về một nguồn dự kiến.
            const supply = await tx.expectedSupply.findUniqueOrThrow({
                where: { id: allocation.expectedSupplyId },
            })
            const fulfilledActualQty = Prisma.Decimal.max(
                new Prisma.Decimal(supply.fulfilledActualQty).minus(contribution),
                0,
            )
            await tx.expectedSupply.update({
                where: { id: supply.id },
                data: {
                    fulfilledActualQty,
                    status:
                        supply.status === ExpectedSupplyStatus.CANCELLED
                            ? ExpectedSupplyStatus.CANCELLED
                            : fulfilledActualQty.greaterThan(0)
                              ? ExpectedSupplyStatus.PARTIALLY_FULFILLED
                              : ExpectedSupplyStatus.OPEN,
                    version: { increment: 1 },
                },
            })
        }
    }

    async reverseReceipt(
        tx: Prisma.TransactionClient,
        args: { goodsReceiptId: string; effectiveAt: Date; actorId?: string | null },
    ) {
        const original = await tx.inventoryPosting.findUnique({
            where: { goodsReceiptId: args.goodsReceiptId },
            select: { id: true, postingNo: true, status: true },
        })
        if (!original) return null
        if (original.status === 'REVERSED') return Object.assign(original, { affectedSalesOrderIds: [] as string[] })
        await this.releaseExpectedSupplyAllocations(tx, args.goodsReceiptId)

        // Hủy phiếu khi đã có đơn bán giữ trên hàng của phiếu: nhả phần giữ đó (đơn quay về chờ
        // hàng) thay vì chặn hủy. Phần đã xuất thì vẫn chặn ở bước đảo tồn bên dưới.
        const entries = await tx.inventoryLedgerEntry.findMany({
            where: { postingId: original.id },
            select: { warehouseId: true, ownerPartyId: true, inventoryLotId: true },
        })
        const heldLines = entries.length
            ? await tx.inventoryReservationLine.findMany({
                  where: {
                      activeActualQty: { gt: 0 },
                      OR: entries.map((entry) => ({
                          warehouseId: entry.warehouseId,
                          ownerPartyId: entry.ownerPartyId,
                          inventoryLotId: entry.inventoryLotId,
                      })),
                  },
                  select: {
                      id: true,
                      activeActualQty: true,
                      activeV15Qty: true,
                      reservation: { select: { salesOrderId: true } },
                  },
              })
            : []
        const affectedSalesOrderIds = new Set<string>()
        for (const held of heldLines) {
            await this.inventory.releaseReservationLine(tx, {
                reservationLineId: held.id,
                actualQty: held.activeActualQty,
                v15Qty: held.activeV15Qty,
                idempotencyKey: `goods-receipt:${args.goodsReceiptId}:void-unreserve:${held.id}`,
                occurredAt: args.effectiveAt,
                actorId: args.actorId,
                reason: 'Hủy phiếu nhập: hàng giữ cho đơn không còn',
            })
            if (held.reservation.salesOrderId) affectedSalesOrderIds.add(held.reservation.salesOrderId)
        }

        const restrictions = await tx.inventoryPendingRelease.findMany({
            where: {
                receiptLine: { goodsReceiptId: args.goodsReceiptId },
                status: { in: ['ACTIVE', 'PARTIALLY_RELEASED'] },
            },
        })
        for (const restriction of restrictions) {
            await this.inventory.changeRestriction(tx, {
                kind: 'PENDING_RELEASE',
                restrictionId: restriction.id,
                type: RestrictionEventType.RELEASE,
                actualQty: restriction.activeActualQty,
                v15Qty: restriction.activeV15Qty,
                idempotencyKey: `goods-receipt:${args.goodsReceiptId}:void-release:${restriction.id}`,
                occurredAt: args.effectiveAt,
                actorId: args.actorId,
                reason: 'Đảo phiếu nhập kho',
            })
        }
        const corrections = await tx.inventoryPosting.findMany({
            where: { stockAdjustment: { reasonCode: `TERM_RECEIPT_CORRECTION:${args.goodsReceiptId}` }, status: 'POSTED' },
            orderBy: { postedAt: 'desc' },
            select: { id: true, postingNo: true },
        })
        for (const correction of corrections) {
            await this.inventory.reverse(tx, { postingId: correction.id, postingNo: `${correction.postingNo}-REV`, idempotencyKey: `goods-receipt:${args.goodsReceiptId}:reverse-correction:${correction.id}`, effectiveAt: args.effectiveAt, postedById: args.actorId })
        }
        const reversal = await this.inventory.reverse(tx, {
            postingId: original.id,
            postingNo: `${original.postingNo}-REV`,
            idempotencyKey: `goods-receipt:${args.goodsReceiptId}:reverse`,
            effectiveAt: args.effectiveAt,
            postedById: args.actorId,
        })
        // Trạng thái đơn bán suy ra từ phần giữ: đơn mất hàng giữ quay về chờ hàng.
        const orderStatus = new SalesOrderStatusService()
        for (const salesOrderId of affectedSalesOrderIds) {
            await orderStatus.recompute(tx, salesOrderId)
        }
        return Object.assign(reversal, { affectedSalesOrderIds: [...affectedSalesOrderIds] })
    }

    /**
     * Hủy hóa đơn: chỉ khóa lại phần mà các hóa đơn còn hiệu lực không còn phủ. Gọi SAU khi
     * hóa đơn đã chuyển trạng thái hủy để nó không còn được tính là còn hiệu lực.
     */
    async restorePendingForVoidedInvoice(
        tx: Prisma.TransactionClient,
        args: { goodsReceiptId: string; supplierInvoiceId: string; occurredAt: Date; actorId?: string | null },
    ) {
        for (const { restriction, gap } of await this.pendingInvoiceGaps(tx, args.goodsReceiptId)) {
            const missingQty = new Prisma.Decimal(restriction.originalActualQty).minus(restriction.activeActualQty)
            const restoreQty = Prisma.Decimal.min(gap.negated(), missingQty)
            if (!restoreQty.greaterThan(0)) continue
            const missingV15 =
                restriction.originalV15Qty == null
                    ? null
                    : new Prisma.Decimal(restriction.originalV15Qty).minus(restriction.activeV15Qty ?? 0)
            const restoreV15 =
                missingV15 == null
                    ? null
                    : restoreQty.equals(missingQty)
                      ? missingV15
                      : Prisma.Decimal.min(
                            new Prisma.Decimal(restriction.originalV15Qty ?? 0)
                                .mul(restoreQty)
                                .div(restriction.originalActualQty)
                                .toDecimalPlaces(6),
                            missingV15,
                        )
            try {
                await this.inventory.changeRestriction(tx, {
                    kind: 'PENDING_RELEASE',
                    restrictionId: restriction.id,
                    type: RestrictionEventType.ACTIVATE,
                    actualQty: restoreQty,
                    v15Qty: restoreV15,
                    idempotencyKey: `goods-receipt:${args.goodsReceiptId}:invoice-void:${restriction.id}:${args.supplierInvoiceId}`,
                    occurredAt: args.occurredAt,
                    actorId: args.actorId,
                    reason: 'Hóa đơn nhà cung cấp bị hủy',
                })
            } catch (error) {
                const code = (error as { response?: { code?: string } })?.response?.code
                if (
                    code !== 'INVENTORY_AVAILABILITY_INVARIANT_VIOLATION' &&
                    code !== 'INVENTORY_V15_AVAILABILITY_INVARIANT_VIOLATION'
                ) {
                    throw error
                }
                throw new ConflictException({
                    code: 'INVOICE_GOODS_ALREADY_COMMITTED',
                    message:
                        'Không thể hủy hóa đơn: hàng của phiếu nhập này đã được giữ cho đơn bán hoặc đã xuất. Nhả giữ hoặc xử lý chứng từ bán trước.',
                    goodsReceiptId: args.goodsReceiptId,
                    restoreQty: restoreQty.toString(),
                })
            }
        }
    }
}
