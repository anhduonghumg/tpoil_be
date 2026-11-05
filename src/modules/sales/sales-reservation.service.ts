import { BadRequestException, ConflictException, Injectable } from '@nestjs/common'
import {
    Prisma,
    PurchaseOrderStatus,
    ReservationStatus,
    RestrictionEventType,
    SalesDeliveryStatus,
    SalesHoldReallocationStatus,
    SalesOrderKind,
    SalesOrderStatus,
    SalesOrderSupplySource,
} from '@prisma/client'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import { SalesActor } from './sales-order-workflow.service'

export type ReserveLotOutcome = {
    inventoryLotId: string
    lotNo: string
    warehouseId: string
    warehouseName: string
    supplierPartyId: string
    supplierCode: string
    supplierName: string
    releaseCode: SalesOrderSupplySource
    actualQty: string
}

export type ReserveLineOutcome = {
    salesOrderLineId: string
    lineNo: number
    productId: string
    productName: string
    warehouseId: string
    warehouseName: string
    requestedQty: string
    reservedQty: string
    shortageQty: string
    allocations: ReserveLotOutcome[]
}

export type ReserveOutcome = {
    reservationId: string | null
    fullyReserved: boolean
    lines: ReserveLineOutcome[]
}

/** Đủ để đọc bảng phân bổ lại, dùng được cả trong lẫn ngoài transaction. */
type PrismaLike = Pick<Prisma.TransactionClient, 'salesHoldReallocation'>

type FreshHoldLine = {
    reservationLineId: string
    warehouseId: string
    ownerPartyId: string
    inventoryLotId: string
    qty: Prisma.Decimal
}

export type SupplierChoiceOption = {
    supplierPartyId: string
    supplierCode: string
    supplierName: string
    supplySource: SalesOrderSupplySource
    availableQty: string
}

export type SupplierChoicePreview = {
    fifoAllocations: ReserveLotOutcome[]
    supplierOptions: SupplierChoiceOption[]
    availableQty: string
    shortageQty: string
}

/** Phiếu phân bổ lại đã lấy hàng mà đơn bị lấy còn chờ bù. */
export const OPEN_HOLD_REALLOCATION_STATUSES: SalesHoldReallocationStatus[] = [
    SalesHoldReallocationStatus.PENDING_BACKFILL,
    SalesHoldReallocationStatus.PARTIALLY_BACKFILLED,
]

@Injectable()
export class SalesReservationService {
    constructor(
        private readonly inventory: InventoryCoreService,
        private readonly events: SalesWorkflowEventsService,
    ) {}

    async nextReservationNo(tx: Prisma.TransactionClient, orderDate: Date) {
        const year = String(orderDate.getUTCFullYear()).slice(-2)
        const month = String(orderDate.getUTCMonth() + 1).padStart(2, '0')
        const period = `${year}${month}`
        const sequence = await tx.documentSequence.upsert({
            where: { moduleCode_period: { moduleCode: 'SALES_RESERVATION', period } },
            create: { moduleCode: 'SALES_RESERVATION', period, currentNo: 1 },
            update: { currentNo: { increment: 1 } },
        })
        return `GH${period}${String(sequence.currentNo).padStart(4, '0')}`
    }

    /** Tồn khả dụng theo lô; lô đồng thời mang mã NCC và mã rút TP/NCC. */
    private async fifoLots(
        tx: Prisma.TransactionClient,
        key: {
            warehouseId?: string
            warehouseAreaId?: string
            productId: string
            ownerPartyId: string
            supplySource: SalesOrderSupplySource
            supplierPartyId?: string
            purchaseOrderLineIds?: string[]
        },
        lock = true,
        /** SELL: giữ cho đơn — hàng chờ mở xuất vẫn giữ được. ISSUE: sắp xuất — chỉ lấy hàng đã mở xuất. */
        purpose: 'SELL' | 'ISSUE' = 'SELL',
    ) {
        if (Boolean(key.warehouseId) === Boolean(key.warehouseAreaId)) {
            throw new BadRequestException('FIFO_LOCATION_SCOPE_INVALID')
        }
        const stock = await tx.stockBalance.findMany({
            where: {
                ...(key.warehouseId
                    ? { warehouseId: key.warehouseId }
                    : { warehouse: { areaId: key.warehouseAreaId } }),
                productId: key.productId,
                ownerPartyId: key.ownerPartyId,
                actualQty: { gt: 0 },
                lot: {
                    releaseCode: key.supplySource,
                    supplierPartyId: key.supplierPartyId ?? { not: null },
                    ...(key.purchaseOrderLineIds !== undefined
                        ? {
                              receiptLine: {
                                  purchaseOrderLineId: { in: key.purchaseOrderLineIds },
                              },
                          }
                        : {}),
                },
            },
            include: {
                warehouse: { select: { id: true, name: true } },
                lot: {
                    select: {
                        id: true,
                        lotNo: true,
                        receivedAt: true,
                        releaseCode: true,
                        supplierPartyId: true,
                        supplier: { select: { id: true, code: true, name: true } },
                    },
                },
            },
            orderBy: [
                { lot: { receivedAt: 'asc' } },
                { lot: { lotNo: 'asc' } },
                { warehouse: { code: 'asc' } },
            ],
        })
        if (!stock.length) return []

        // Cùng thứ tự khoá ở mọi lượt duyệt để không giữ trùng một lô khi xử lý đồng thời.
        if (lock) {
            for (const row of stock) {
                const lockKey = `sales-fifo:${row.warehouseId}:${row.productId}:${row.ownerPartyId}:${row.inventoryLotId}`
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`
            }
        }

        // Lượng giữ/chờ/khóa tính đúng theo kho và chủ hàng của từng dòng tồn: cùng một lô
        // nằm ở kho khác thì lượng giữ ở kho đó không được trừ vào đây.
        const restrictions = await this.inventory.lotRestrictions(
            tx,
            stock.map((row) => row.inventoryLotId),
        )

        return stock.map((row) => ({
            ...row,
            availableQty: Prisma.Decimal.max(
                new Prisma.Decimal(row.actualQty).minus(
                    purpose === 'SELL' ? restrictions(row).unsellable : restrictions(row).unavailable,
                ),
                0,
            ),
        }))
    }

    /**
     * Phương án chỉ để hiển thị trên hàng đợi duyệt. Không giữ tồn và không khóa lô; khi duyệt
     * reserveOrder vẫn tính và khóa lại để tránh hai quản lý cùng duyệt vào một lượng hàng.
     */
    async previewSupplierChoices(
        tx: Prisma.TransactionClient,
        key: {
            warehouseId?: string
            warehouseAreaId?: string
            productId: string
            ownerPartyId: string
            supplySource: SalesOrderSupplySource
        },
        requestedQtyInput: Prisma.Decimal.Value,
    ): Promise<SupplierChoicePreview> {
        // FIFO mặc định vẫn theo nguồn Sale đã chọn. Danh sách chọn thủ công phải nhìn
        // được cả TP và NCC tại cùng kho/khu vực để quản lý có thể đổi nguồn cấp hàng.
        const candidates = await this.fifoLots(tx, key, false)
        const alternateSource =
            key.supplySource === SalesOrderSupplySource.TP
                ? SalesOrderSupplySource.NCC
                : SalesOrderSupplySource.TP
        const alternateCandidates = await this.fifoLots(
            tx,
            { ...key, supplySource: alternateSource },
            false,
        )
        const supplierTotals = new Map<string, SupplierChoiceOption & { qty: Prisma.Decimal }>()
        for (const candidate of [...candidates, ...alternateCandidates]) {
            if (
                !candidate.lot.supplier ||
                !candidate.lot.releaseCode ||
                !candidate.availableQty.greaterThan(0)
            ) {
                continue
            }
            const optionKey = `${candidate.lot.supplier.id}:${candidate.lot.releaseCode}`
            const current = supplierTotals.get(optionKey)
            if (current) {
                current.qty = current.qty.plus(candidate.availableQty)
                current.availableQty = current.qty.toString()
            } else {
                supplierTotals.set(optionKey, {
                    supplierPartyId: candidate.lot.supplier.id,
                    supplierCode: candidate.lot.supplier.code,
                    supplierName: candidate.lot.supplier.name,
                    supplySource: candidate.lot.releaseCode,
                    availableQty: candidate.availableQty.toString(),
                    qty: candidate.availableQty,
                })
            }
        }

        const requestedQty = new Prisma.Decimal(requestedQtyInput)
        let missing = requestedQty
        const fifoAllocations: ReserveLotOutcome[] = []
        for (const candidate of candidates) {
            if (!missing.greaterThan(0)) break
            if (!candidate.availableQty.greaterThan(0) || !candidate.lot.supplier || !candidate.lot.releaseCode) continue
            const takeQty = Prisma.Decimal.min(missing, candidate.availableQty)
            fifoAllocations.push({
                inventoryLotId: candidate.inventoryLotId,
                lotNo: candidate.lot.lotNo,
                warehouseId: candidate.warehouseId,
                warehouseName: candidate.warehouse.name,
                supplierPartyId: candidate.lot.supplier.id,
                supplierCode: candidate.lot.supplier.code,
                supplierName: candidate.lot.supplier.name,
                releaseCode: candidate.lot.releaseCode,
                actualQty: takeQty.toString(),
            })
            missing = missing.minus(takeQty)
        }

        return {
            fifoAllocations,
            supplierOptions: [...supplierTotals.values()].map(({ qty: _qty, ...option }) => option),
            availableQty: requestedQty.minus(Prisma.Decimal.max(missing, 0)).toString(),
            shortageQty: Prisma.Decimal.max(missing, 0).toString(),
        }
    }

    /** Giữ chi tiết theo lô cho một dòng rút sau khi lượng giữ của đơn lô đã được nhả. */
    /**
     * Giữ đúng phần TĂNG của một dòng đã xuất, tại kho đã xuất, cho lệnh xuất bổ sung. Một
     * phiếu giữ riêng (không gắn phiếu rút) để ghi nhận xuất bổ sung tiêu đúng phần này.
     */
    async reserveForSupplementary(
        tx: Prisma.TransactionClient,
        args: {
            salesOrderId: string
            salesOrderLineId: string
            warehouseId: string
            ownerPartyId: string
            qty: Prisma.Decimal
            v15Qty: Prisma.Decimal | null
            idempotencyPrefix: string
            actor: SalesActor
        },
    ) {
        const order = await tx.salesOrder.findUniqueOrThrow({
            where: { id: args.salesOrderId },
            select: {
                orderNo: true,
                orderDate: true,
                legalEntityId: true,
                customerPartyId: true,
                lines: {
                    where: { id: args.salesOrderLineId },
                    select: { productId: true, supplySource: true, preferredSupplierPartyId: true },
                },
            },
        })
        const line = order.lines[0]
        const reservation = await tx.inventoryReservation.create({
            data: {
                reservationNo: await this.nextReservationNo(tx, order.orderDate),
                legalEntityId: order.legalEntityId,
                customerPartyId: order.customerPartyId,
                salesOrderId: args.salesOrderId,
                expiresAt: null,
                note: `Giữ hàng cho xuất bổ sung đơn ${order.orderNo}`,
            },
            select: { id: true },
        })
        const result = await this.reserveWithdrawalLine(tx, {
            reservationId: reservation.id,
            startLineNo: 0,
            warehouseId: args.warehouseId,
            productId: line.productId,
            ownerPartyId: args.ownerPartyId,
            salesOrderLineId: args.salesOrderLineId,
            withdrawalRequestLineId: null,
            requestedQty: args.qty,
            requestedV15Qty: args.v15Qty,
            supplySource: line.supplySource,
            supplierPartyId: line.preferredSupplierPartyId,
            actorId: args.actor.userId,
            idempotencyPrefix: args.idempotencyPrefix,
        })
        return { reservationId: reservation.id, shortageQty: result.shortageQty }
    }

    async reserveWithdrawalLine(
        tx: Prisma.TransactionClient,
        args: {
            reservationId: string
            startLineNo: number
            warehouseId: string
            productId: string
            ownerPartyId: string
            salesOrderLineId: string
            withdrawalRequestLineId: string | null
            requestedQty: Prisma.Decimal.Value
            requestedV15Qty?: Prisma.Decimal.Value | null
            supplySource: SalesOrderSupplySource
            supplierPartyId?: string | null
            actorId?: string | null
            idempotencyPrefix: string
        },
    ) {
        const requestedQty = new Prisma.Decimal(args.requestedQty)
        let missing = requestedQty
        let lineNo = args.startLineNo
        const allocations: ReserveLotOutcome[] = []
        // Phiếu rút/xuất bổ sung giữ hàng để xuất ngay: chỉ lấy lô đã được mở xuất.
        const candidates = await this.fifoLots(
            tx,
            {
                warehouseId: args.warehouseId,
                productId: args.productId,
                ownerPartyId: args.ownerPartyId,
                supplySource: args.supplySource,
                supplierPartyId: args.supplierPartyId ?? undefined,
            },
            true,
            'ISSUE',
        )
        for (const candidate of candidates) {
            if (!missing.greaterThan(0)) break
            if (
                !candidate.availableQty.greaterThan(0) ||
                !candidate.lot.supplier ||
                !candidate.lot.releaseCode
            ) {
                continue
            }
            const takeQty = Prisma.Decimal.min(missing, candidate.availableQty)
            const requestedV15Qty =
                args.requestedV15Qty == null
                    ? null
                    : new Prisma.Decimal(args.requestedV15Qty).mul(takeQty).div(requestedQty)
            const reservationLine = await tx.inventoryReservationLine.create({
                data: {
                    reservationId: args.reservationId,
                    lineNo: ++lineNo,
                    warehouseId: candidate.warehouseId,
                    productId: candidate.productId,
                    ownerPartyId: candidate.ownerPartyId,
                    salesOrderLineId: args.salesOrderLineId,
                    withdrawalRequestLineId: args.withdrawalRequestLineId,
                    inventoryLotId: candidate.inventoryLotId,
                    requestedActualQty: takeQty,
                    requestedV15Qty,
                },
            })
            await this.inventory.activateReservationLine(tx, {
                reservationLineId: reservationLine.id,
                actualQty: takeQty,
                v15Qty: requestedV15Qty,
                idempotencyKey: `${args.idempotencyPrefix}:${reservationLine.id}`,
                occurredAt: new Date(),
                actorId: args.actorId,
                reason: `Giữ FIFO lô ${candidate.lot.lotNo} cho phiếu rút`,
            })
            allocations.push({
                inventoryLotId: candidate.inventoryLotId,
                lotNo: candidate.lot.lotNo,
                warehouseId: candidate.warehouseId,
                warehouseName: candidate.warehouse.name,
                supplierPartyId: candidate.lot.supplier.id,
                supplierCode: candidate.lot.supplier.code,
                supplierName: candidate.lot.supplier.name,
                releaseCode: candidate.lot.releaseCode,
                actualQty: takeQty.toString(),
            })
            missing = missing.minus(takeQty)
        }
        return { lineNo, allocations, shortageQty: Prisma.Decimal.max(missing, 0) }
    }

    async reserveOrder(
        tx: Prisma.TransactionClient,
        orderId: string,
        actor: SalesActor,
    ): Promise<ReserveOutcome> {
        // Một đơn có thể được duyệt/nhập từ nhiều cửa sổ cùng lúc. Khóa đầu đơn
        // trước khi đọc lượng đã giữ để hai transaction không cùng giữ đủ một dòng.
        await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${orderId}::uuid FOR UPDATE`
        const order = await tx.salesOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: {
                legalEntity: { select: { partyId: true } },
                lines: {
                    orderBy: { lineNo: 'asc' },
                    include: {
                        product: { select: { name: true } },
                        issueWarehouse: {
                            select: {
                                id: true,
                                name: true,
                                areaId: true,
                                legalEntity: { select: { partyId: true } },
                            },
                        },
                        receivingWarehouseArea: {
                            select: { id: true, name: true },
                        },
                        purchaseAllocations: {
                            where: {
                                purchaseOrderLine: {
                                    purchaseOrder: { status: { not: PurchaseOrderStatus.CANCELLED } },
                                },
                            },
                            select: { purchaseOrderLineId: true },
                        },
                        lotPosition: { select: { totalQty: true, issuedQty: true, adjustedQty: true } },
                    },
                },
            },
        })

        // Mọi phiếu giữ còn lượng hiệu lực đều tính là "đã giữ" — kể cả phiếu đã nhả một
        // phần, và cả phiếu của các lần rút (chúng cũng mang salesOrderId của đơn lô).
        const openReservations = await tx.inventoryReservation.findMany({
            where: {
                salesOrderId: orderId,
                status: {
                    in: [ReservationStatus.DRAFT, ReservationStatus.ACTIVE, ReservationStatus.PARTIALLY_RELEASED],
                },
            },
            include: {
                lines: {
                    include: {
                        warehouse: { select: { id: true, name: true } },
                        lot: {
                            select: {
                                id: true,
                                lotNo: true,
                                releaseCode: true,
                                supplier: { select: { id: true, code: true, name: true } },
                            },
                        },
                    },
                },
            },
        })

        // Earlier day-trade receipts were temporarily blocked with
        // AWAITING_SUPPLIER_INVOICE, even though this flow may physically deliver before
        // the supplier invoice arrives. Release only the restrictions tied to purchase
        // lines allocated to this sales order, then immediately reserve those exact lots
        // for the linked customer. This also repairs receipts posted before the rule was
        // corrected, without releasing stock for any other order.
        if (order.kind === SalesOrderKind.DAY_TRADE) {
            const allocatedPurchaseLineIds = order.lines.flatMap((line) =>
                line.purchaseAllocations.map((allocation) => allocation.purchaseOrderLineId),
            )
            if (allocatedPurchaseLineIds.length) {
                const pendingRestrictions = await tx.inventoryPendingRelease.findMany({
                    where: {
                        status: { in: ['ACTIVE', 'PARTIALLY_RELEASED'] },
                        reasonCode: 'AWAITING_SUPPLIER_INVOICE',
                        receiptLine: { purchaseOrderLineId: { in: allocatedPurchaseLineIds } },
                    },
                    select: { id: true, activeActualQty: true, activeV15Qty: true },
                })
                for (const restriction of pendingRestrictions) {
                    if (new Prisma.Decimal(restriction.activeActualQty).lessThanOrEqualTo(0)) continue
                    await this.inventory.changeRestriction(tx, {
                        kind: 'PENDING_RELEASE',
                        restrictionId: restriction.id,
                        type: RestrictionEventType.RELEASE,
                        actualQty: restriction.activeActualQty,
                        v15Qty: restriction.activeV15Qty,
                        idempotencyKey: `sales-order:${orderId}:day-trade-release-pending:${restriction.id}`,
                        occurredAt: new Date(),
                        actorId: actor.userId,
                        reason: `Giải phóng hàng đối ứng để giữ cho đơn bán ${order.orderNo}`,
                    })
                }
            }
        }

        const alreadyHeld = new Map<string, Prisma.Decimal>()
        const existingAllocations = new Map<string, ReserveLotOutcome[]>()
        for (const reservation of openReservations) {
            for (const line of reservation.lines) {
                if (!line.salesOrderLineId) continue
                const activeQty = new Prisma.Decimal(line.activeActualQty)
                alreadyHeld.set(
                    line.salesOrderLineId,
                    (alreadyHeld.get(line.salesOrderLineId) ?? new Prisma.Decimal(0)).plus(activeQty),
                )
                if (!activeQty.greaterThan(0) || !line.lot?.supplier || !line.lot.releaseCode) continue
                const allocations = existingAllocations.get(line.salesOrderLineId) ?? []
                allocations.push({
                    inventoryLotId: line.lot.id,
                    lotNo: line.lot.lotNo,
                    warehouseId: line.warehouse.id,
                    warehouseName: line.warehouse.name,
                    supplierPartyId: line.lot.supplier.id,
                    supplierCode: line.lot.supplier.code,
                    supplierName: line.lot.supplier.name,
                    releaseCode: line.lot.releaseCode,
                    actualQty: activeQty.toString(),
                })
                existingAllocations.set(line.salesOrderLineId, allocations)
            }
        }

        let reservationId =
            (openReservations.find((row) => row.status !== ReservationStatus.PARTIALLY_RELEASED) ??
                openReservations[0])?.id ?? null

        // Lượng đã xuất thật theo dòng (lệnh xuất cấp đơn đã ghi nhận, trừ phần khách trả lại).
        const postedByLine = new Map<string, Prisma.Decimal>()
        if (order.kind !== SalesOrderKind.LOT) {
            const postedLines = await tx.salesDeliveryLine.findMany({
                where: {
                    salesOrderLineId: { in: order.lines.map((line) => line.id) },
                    delivery: { status: SalesDeliveryStatus.POSTED, withdrawalRequestId: null },
                },
                select: {
                    salesOrderLineId: true,
                    actualQty: true,
                    returnLines: {
                        where: { salesReturn: { status: 'POSTED' } },
                        select: { actualQty: true },
                    },
                },
            })
            for (const line of postedLines) {
                const net = new Prisma.Decimal(line.actualQty ?? 0).minus(
                    line.returnLines.reduce((sum, row) => sum.plus(row.actualQty ?? 0), new Prisma.Decimal(0)),
                )
                postedByLine.set(
                    line.salesOrderLineId,
                    (postedByLine.get(line.salesOrderLineId) ?? new Prisma.Decimal(0)).plus(net),
                )
            }
        }
        let freshReservationId: string | null = null
        let freshLineNo = 0
        const outcomes: ReserveLineOutcome[] = []
        // Dòng giữ mới tạo trong lượt này, để ghi nhận là hàng bù nếu dòng đơn đang chờ bù.
        const freshLinesByOrderLine = new Map<string, FreshHoldLine[]>()

        for (const orderLine of order.lines) {
            if (!orderLine.issueWarehouse && !orderLine.receivingWarehouseArea) continue
            const orderedQty = new Prisma.Decimal(orderLine.orderedActualQty)
            // Đơn lô chỉ còn phải giữ phần khách CHƯA rút và chưa bị điều chỉnh giảm. Lấy
            // nguyên lượng đặt làm đích thì mỗi lần giữ lại (hủy phiếu rút, "Giữ hàng lại",
            // duyệt điều chỉnh) sẽ giữ thêm đúng phần đã rút — tồn bị khóa ảo.
            const position = order.kind === SalesOrderKind.LOT ? orderLine.lotPosition : null
            // Dòng đơn lấy 1 lần đã xuất xong thì không giữ gì thêm theo lượng đặt: phần tăng
            // sau khi xuất có hàng giữ riêng cho lệnh xuất bổ sung (reserveForSupplementary).
            // Đơn đối ứng xuất được nhiều lần nên chỉ còn giữ phần chưa xuất.
            const postedQty = postedByLine.get(orderLine.id) ?? new Prisma.Decimal(0)
            const targetQty = position
                ? Prisma.Decimal.max(
                      new Prisma.Decimal(position.totalQty).minus(position.issuedQty).minus(position.adjustedQty),
                      0,
                  )
                : order.kind === SalesOrderKind.SINGLE && orderLine.effectiveDeliveryLineId
                  ? new Prisma.Decimal(0)
                  : Prisma.Decimal.max(orderedQty.minus(postedQty), 0)
            let reservedNow = alreadyHeld.get(orderLine.id) ?? new Prisma.Decimal(0)
            let missing = Prisma.Decimal.max(targetQty.minus(reservedNow), 0)
            const allocations = [...(existingAllocations.get(orderLine.id) ?? [])]

            if (missing.greaterThan(0)) {
                const candidates = await this.fifoLots(tx, {
                    warehouseId: orderLine.issueWarehouse?.id,
                    warehouseAreaId: orderLine.receivingWarehouseArea?.id,
                    productId: orderLine.productId,
                    ownerPartyId: order.legalEntity.partyId,
                    supplySource: orderLine.supplySource,
                    supplierPartyId: orderLine.preferredSupplierPartyId ?? undefined,
                    purchaseOrderLineIds:
                        order.kind === SalesOrderKind.DAY_TRADE
                            ? orderLine.purchaseAllocations.map((allocation) => allocation.purchaseOrderLineId)
                            : undefined,
                })
                for (const candidate of candidates) {
                    if (!missing.greaterThan(0)) break
                    if (!candidate.availableQty.greaterThan(0) || !candidate.lot.supplier || !candidate.lot.releaseCode) continue
                    const takeQty = Prisma.Decimal.min(missing, candidate.availableQty)

                    if (!freshReservationId) {
                        const fresh = await tx.inventoryReservation.create({
                            data: {
                                reservationNo: await this.nextReservationNo(tx, order.orderDate),
                                legalEntityId: order.legalEntityId,
                                customerPartyId: order.customerPartyId,
                                salesOrderId: orderId,
                                expiresAt: null,
                                note: `Giữ hàng FIFO cho đơn bán ${order.orderNo}`,
                            },
                        })
                        freshReservationId = fresh.id
                        reservationId = reservationId ?? fresh.id
                    }

                    const requestedV15Qty =
                        orderLine.orderedV15Qty == null
                            ? null
                            : new Prisma.Decimal(orderLine.orderedV15Qty).times(takeQty).div(orderedQty)
                    const reservationLine = await tx.inventoryReservationLine.create({
                        data: {
                            reservationId: freshReservationId,
                            lineNo: ++freshLineNo,
                            warehouseId: candidate.warehouseId,
                            productId: candidate.productId,
                            ownerPartyId: candidate.ownerPartyId,
                            salesOrderLineId: orderLine.id,
                            inventoryLotId: candidate.inventoryLotId,
                            requestedActualQty: takeQty,
                            requestedV15Qty,
                        },
                    })
                    await this.inventory.activateReservationLine(tx, {
                        reservationLineId: reservationLine.id,
                        actualQty: takeQty,
                        v15Qty: requestedV15Qty,
                        idempotencyKey: `sales-order:${orderId}:fifo:${reservationLine.id}`,
                        occurredAt: new Date(),
                        actorId: actor.userId,
                        reason: `Giữ FIFO lô ${candidate.lot.lotNo} cho đơn bán ${order.orderNo}`,
                    })
                    const freshLines = freshLinesByOrderLine.get(orderLine.id) ?? []
                    freshLines.push({
                        reservationLineId: reservationLine.id,
                        warehouseId: candidate.warehouseId,
                        ownerPartyId: candidate.ownerPartyId,
                        inventoryLotId: candidate.inventoryLotId,
                        qty: takeQty,
                    })
                    freshLinesByOrderLine.set(orderLine.id, freshLines)
                    allocations.push({
                        inventoryLotId: candidate.inventoryLotId,
                        lotNo: candidate.lot.lotNo,
                        warehouseId: candidate.warehouseId,
                        warehouseName: candidate.warehouse.name,
                        supplierPartyId: candidate.lot.supplier.id,
                        supplierCode: candidate.lot.supplier.code,
                        supplierName: candidate.lot.supplier.name,
                        releaseCode: candidate.lot.releaseCode,
                        actualQty: takeQty.toString(),
                    })
                    missing = missing.minus(takeQty)
                    reservedNow = reservedNow.plus(takeQty)
                }
            }

            outcomes.push({
                salesOrderLineId: orderLine.id,
                lineNo: orderLine.lineNo,
                productId: orderLine.productId,
                productName: orderLine.product.name,
                warehouseId:
                    orderLine.issueWarehouse?.id ?? orderLine.receivingWarehouseArea!.id,
                warehouseName:
                    orderLine.issueWarehouse?.name ?? orderLine.receivingWarehouseArea!.name,
                requestedQty: targetQty.toString(),
                reservedQty: reservedNow.toString(),
                shortageQty: Prisma.Decimal.max(targetQty.minus(reservedNow), 0).toString(),
                allocations,
            })
        }

        const fullyReserved =
            outcomes.length > 0 && outcomes.every((row) => new Prisma.Decimal(row.shortageQty).isZero())

        await this.settleHoldReallocations(tx, {
            orderId,
            lines: outcomes.map((row) => ({
                salesOrderLineId: row.salesOrderLineId,
                shortageQty: new Prisma.Decimal(row.shortageQty),
                freshLines: freshLinesByOrderLine.get(row.salesOrderLineId) ?? [],
            })),
            actor,
        })

        await this.events.record(tx, {
            entityType: 'SALES_ORDER',
            entityId: orderId,
            eventType: 'RESERVE',
            actorId: actor.userId,
            toStatus: fullyReserved
                ? SalesOrderStatus.RESERVED
                : outcomes.some((row) => !new Prisma.Decimal(row.reservedQty).isZero())
                  ? SalesOrderStatus.PARTIALLY_RESERVED
                  : SalesOrderStatus.AWAITING_STOCK,
            metadata: { lines: outcomes } as unknown as Prisma.InputJsonObject,
        })

        return { reservationId, fullyReserved, lines: outcomes }
    }

    /**
     * Quản lý kho có thể đổi mã NCC bằng cách chọn lô khác trước khi xuất. Toàn bộ
     * lượng giữ cũ được nhả và giữ lại đúng các lô mới trong cùng giao dịch xác nhận.
     */
    async reallocateSingleDelivery(
        tx: Prisma.TransactionClient,
        deliveryId: string,
        inputs: Array<{
            salesDeliveryLineId: string
            actualQty: number
            v15Qty?: number
            allocations: Array<{ inventoryLotId: string; actualQty: number; v15Qty?: number }>
        }>,
        actor: SalesActor,
    ) {
        const delivery = await tx.salesDelivery.findUniqueOrThrow({
            where: { id: deliveryId },
            include: {
                salesOrder: {
                    select: {
                        id: true,
                        kind: true,
                        orderNo: true,
                        orderDate: true,
                        legalEntityId: true,
                        customerPartyId: true,
                    },
                },
                lines: {
                    include: {
                        orderLine: {
                            select: {
                                id: true,
                                productId: true,
                                supplySource: true,
                                orderedActualQty: true,
                                orderedV15Qty: true,
                            },
                        },
                    },
                },
            },
        })
        if (
            delivery.salesOrder.kind !== SalesOrderKind.SINGLE &&
            delivery.salesOrder.kind !== SalesOrderKind.DAY_TRADE
        ) return

        const inputByLine = new Map(inputs.map((line) => [line.salesDeliveryLineId, line]))
        const selectedLotIds = [...new Set(inputs.flatMap((line) => line.allocations.map((row) => row.inventoryLotId)))]
        if (!selectedLotIds.length) throw new BadRequestException({ code: 'SALES_ALLOCATION_REQUIRED' })

        const stock = await tx.stockBalance.findMany({
            where: {
                warehouseId: delivery.warehouseId,
                inventoryLotId: { in: selectedLotIds },
                actualQty: { gt: 0 },
            },
            include: {
                lot: {
                    select: {
                        id: true,
                        lotNo: true,
                        productId: true,
                        releaseCode: true,
                        supplierPartyId: true,
                        supplier: { select: { code: true, name: true } },
                    },
                },
            },
        })
        const stockByLot = new Map(stock.map((row) => [row.inventoryLotId, row]))

        for (const lotId of [...selectedLotIds].sort()) {
            const row = stockByLot.get(lotId)
            if (!row) {
                throw new ConflictException({
                    code: 'SALES_SELECTED_LOT_NOT_AVAILABLE',
                    message: 'Lô đã chọn không còn tồn tại tại kho nhận.',
                    inventoryLotId: lotId,
                })
            }
            const lockKey = `sales-fifo:${row.warehouseId}:${row.productId}:${row.ownerPartyId}:${row.inventoryLotId}`
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`
        }

        const oldLines = await tx.inventoryReservationLine.findMany({
            where: {
                salesOrderLineId: { in: delivery.lines.map((line) => line.salesOrderLineId) },
                activeActualQty: { gt: 0 },
                reservation: {
                    salesOrderId: delivery.salesOrder.id,
                    status: {
                        in: [
                            ReservationStatus.DRAFT,
                            ReservationStatus.ACTIVE,
                            ReservationStatus.PARTIALLY_RELEASED,
                        ],
                    },
                },
            },
        })
        for (const line of oldLines) {
            await this.inventory.releaseReservationLine(tx, {
                reservationLineId: line.id,
                actualQty: line.activeActualQty,
                v15Qty: line.activeV15Qty,
                idempotencyKey: `sales-delivery:${deliveryId}:reallocate:release:${line.id}`,
                occurredAt: new Date(),
                actorId: actor.userId,
                reason: `Quản lý kho chọn lại mã NCC/lô cho ${delivery.salesOrder.orderNo}`,
            })
        }

        // Đọc SAU khi đã nhả lượng giữ cũ ở trên, và tính theo đúng kho/chủ hàng của dòng tồn.
        const restrictions = await this.inventory.lotRestrictions(tx, selectedLotIds)
        const requestedByLot = new Map<string, Prisma.Decimal>()

        for (const deliveryLine of delivery.lines) {
            const input = inputByLine.get(deliveryLine.id)
            if (!input) throw new BadRequestException({ code: 'SALES_ISSUE_LINE_MISSING' })
            const allocated = input.allocations.reduce(
                (sum, row) => sum.plus(row.actualQty),
                new Prisma.Decimal(0),
            )
            if (!allocated.equals(input.actualQty)) {
                throw new BadRequestException({ code: 'SALES_ISSUE_ALLOCATION_MISMATCH' })
            }
            const duplicateLots = input.allocations.map((row) => row.inventoryLotId)
            if (new Set(duplicateLots).size !== duplicateLots.length) {
                throw new BadRequestException({ code: 'SALES_ISSUE_DUPLICATE_LOT' })
            }
            for (const allocation of input.allocations) {
                const stockRow = stockByLot.get(allocation.inventoryLotId)
                if (
                    !stockRow ||
                    stockRow.productId !== deliveryLine.orderLine.productId ||
                    stockRow.ownerPartyId !== deliveryLine.ownerPartyId ||
                    stockRow.lot.releaseCode !== deliveryLine.orderLine.supplySource ||
                    !stockRow.lot.supplierPartyId
                ) {
                    throw new BadRequestException({
                        code: 'SALES_LOT_SOURCE_MISMATCH',
                        message: 'Lô đã chọn không đúng mặt hàng hoặc nguồn TP/NCC của đơn.',
                        inventoryLotId: allocation.inventoryLotId,
                    })
                }
                requestedByLot.set(
                    allocation.inventoryLotId,
                    (requestedByLot.get(allocation.inventoryLotId) ?? new Prisma.Decimal(0)).plus(allocation.actualQty),
                )
            }
        }

        for (const [lotId, requestedQty] of requestedByLot) {
            const stockRow = stockByLot.get(lotId)!
            const availableQty = new Prisma.Decimal(stockRow.actualQty).minus(
                restrictions(stockRow).unavailable,
            )
            if (requestedQty.greaterThan(availableQty)) {
                throw new ConflictException({
                    code: 'INSUFFICIENT_SELECTED_SUPPLIER_STOCK',
                    message: `Mã NCC ${stockRow.lot.supplier?.code ?? '—'} không đủ tồn cho lô ${stockRow.lot.lotNo}.`,
                    supplierCode: stockRow.lot.supplier?.code ?? null,
                    inventoryLotId: lotId,
                    requestedQty: requestedQty.toString(),
                    availableQty: availableQty.toString(),
                    shortageQty: requestedQty.minus(availableQty).toString(),
                })
            }
        }

        const fresh = await tx.inventoryReservation.create({
            data: {
                reservationNo: await this.nextReservationNo(tx, delivery.salesOrder.orderDate),
                legalEntityId: delivery.salesOrder.legalEntityId,
                customerPartyId: delivery.salesOrder.customerPartyId,
                salesOrderId: delivery.salesOrder.id,
                expiresAt: null,
                note: `Phân bổ lại tại kho cho ${delivery.salesOrder.orderNo}`,
            },
        })
        let lineNo = 0
        for (const deliveryLine of delivery.lines) {
            const input = inputByLine.get(deliveryLine.id)!
            for (const allocation of input.allocations) {
                const stockRow = stockByLot.get(allocation.inventoryLotId)!
                const actualQty = new Prisma.Decimal(allocation.actualQty)
                const requestedV15Qty =
                    input.v15Qty == null
                        ? null
                        : new Prisma.Decimal(input.v15Qty).times(actualQty).div(input.actualQty)
                const line = await tx.inventoryReservationLine.create({
                    data: {
                        reservationId: fresh.id,
                        lineNo: ++lineNo,
                        warehouseId: delivery.warehouseId,
                        productId: deliveryLine.orderLine.productId,
                        ownerPartyId: stockRow.ownerPartyId,
                        salesOrderLineId: deliveryLine.salesOrderLineId,
                        inventoryLotId: allocation.inventoryLotId,
                        requestedActualQty: actualQty,
                        requestedV15Qty,
                    },
                })
                await this.inventory.activateReservationLine(tx, {
                    reservationLineId: line.id,
                    actualQty,
                    v15Qty: requestedV15Qty,
                    idempotencyKey: `sales-delivery:${deliveryId}:reallocate:activate:${line.id}`,
                    occurredAt: new Date(),
                    actorId: actor.userId,
                    reason: `Kho chọn lô ${stockRow.lot.lotNo}, mã NCC ${stockRow.lot.supplier?.code ?? '—'}`,
                })
            }
        }
    }

    /** Giải phóng toàn bộ lượng đang giữ khi huỷ hoặc đưa đơn về chờ duyệt. */
    async releaseOrder(tx: Prisma.TransactionClient, orderId: string, actor: SalesActor, reason: string) {
        const reservations = await tx.inventoryReservation.findMany({
            where: {
                salesOrderId: orderId,
                status: {
                    in: [
                        ReservationStatus.DRAFT,
                        ReservationStatus.ACTIVE,
                        ReservationStatus.PARTIALLY_RELEASED,
                    ],
                },
            },
            include: { lines: true },
        })
        for (const reservation of reservations) {
            for (const line of reservation.lines) {
                if (!new Prisma.Decimal(line.activeActualQty).greaterThan(0)) continue
                await this.inventory.releaseReservationLine(tx, {
                    reservationLineId: line.id,
                    actualQty: line.activeActualQty,
                    v15Qty: line.activeV15Qty,
                    idempotencyKey: `sales-order:${orderId}:release:${line.id}`,
                    occurredAt: new Date(),
                    actorId: actor.userId,
                    reason,
                })
            }
            await tx.inventoryReservation.update({
                where: { id: reservation.id },
                data: { status: ReservationStatus.RELEASED, version: { increment: 1 } },
            })
        }
        await this.closeHoldReallocationsOnRelease(tx, orderId)
        return reservations.length
    }

    /** Giá vốn đơn vị hiện tại của một lô, đọc từ lớp giá vốn còn lại của lô đó. */
    async lotUnitCost(tx: Prisma.TransactionClient, inventoryLotId: string, ownerPartyId: string) {
        const layer = await tx.inventoryCostLayer.findUnique({
            where: { inventoryLotId_ownerPartyId: { inventoryLotId, ownerPartyId } },
            select: { remainingActualQty: true, remainingValue: true, isProvisional: true },
        })
        // Chưa có lớp giá vốn (hàng nhập trước khi chốt giá): coi là tạm tính, chưa có số.
        if (!layer || !new Prisma.Decimal(layer.remainingActualQty).greaterThan(0)) {
            return { unitCost: new Prisma.Decimal(0), isProvisional: true }
        }
        return {
            unitCost: new Prisma.Decimal(layer.remainingValue).div(layer.remainingActualQty).toDecimalPlaces(8),
            isProvisional: layer.isProvisional,
        }
    }

    /** Lượng một dòng đơn còn chờ bù vì hàng giữ của nó đã được phân bổ lại cho đơn khác. */
    async awaitingBackfillQty(tx: Prisma.TransactionClient | PrismaLike, salesOrderLineId: string) {
        const rows = await tx.salesHoldReallocation.findMany({
            where: { donorSalesOrderLineId: salesOrderLineId, status: { in: OPEN_HOLD_REALLOCATION_STATUSES } },
            select: { takenQty: true, backfilledQty: true, waivedQty: true },
        })
        return rows.reduce(
            (sum, row) =>
                sum.plus(
                    Prisma.Decimal.max(
                        new Prisma.Decimal(row.takenQty).minus(row.backfilledQty).minus(row.waivedQty),
                        0,
                    ),
                ),
            new Prisma.Decimal(0),
        )
    }

    /**
     * Phần chi phí thêm khi lô bù được chuyển từ kho khác về: cước của phiếu chuyển chia đều
     * theo lít, và hao hụt theo định mức rút hàng của kho đi (giá lô / (1 − tỷ lệ) − giá lô).
     * Lô không đi qua phiếu chuyển nào tới kho này thì không có phần thêm.
     */
    private async transferCost(
        tx: Prisma.TransactionClient,
        inventoryLotId: string,
        warehouseId: string,
        baseUnitCost: Prisma.Decimal,
    ) {
        const zero = new Prisma.Decimal(0)
        const line = await tx.inventoryMovementLine.findFirst({
            where: {
                inventoryLotId,
                movement: { toWarehouseId: warehouseId, status: 'COMPLETED' },
            },
            orderBy: { movement: { actualArrivalAt: 'desc' } },
            select: {
                movement: {
                    select: {
                        id: true,
                        fromWarehouseId: true,
                        transferFee: true,
                        lines: { select: { plannedActualQty: true } },
                    },
                },
                lot: { select: { product: { select: { name: true } } } },
            },
        })
        if (!line) return { freightUnitCost: zero, lossUnitCost: zero, movementId: null as string | null }
        const movedQty = line.movement.lines.reduce((sum, item) => sum.plus(item.plannedActualQty), zero)
        const freightUnitCost = movedQty.greaterThan(0)
            ? new Prisma.Decimal(line.movement.transferFee).div(movedQty).toDecimalPlaces(8)
            : zero
        // Nhóm xăng/dầu suy từ tên mặt hàng, cùng cách bảng định mức hao hụt đang dùng.
        const name = (line.lot.product.name ?? '').trim().toLowerCase()
        const productGroup = name.startsWith('xăng') || name.startsWith('xang')
            ? 'GASOLINE'
            : name.startsWith('dầu') || name.startsWith('dau') || name.includes('diesel') || name.includes('điêzen')
              ? 'DIESEL'
              : null
        let lossUnitCost = zero
        if (productGroup && line.movement.fromWarehouseId) {
            const rate = await tx.warehouseLossRate.findUnique({
                where: {
                    warehouseId_productGroup: { warehouseId: line.movement.fromWarehouseId, productGroup },
                },
                select: { withdrawLossRatePercent: true },
            })
            const ratio = new Prisma.Decimal(rate?.withdrawLossRatePercent ?? 0).div(100)
            if (ratio.greaterThan(0) && ratio.lessThan(1)) {
                lossUnitCost = baseUnitCost.div(new Prisma.Decimal(1).minus(ratio)).minus(baseUnitCost).toDecimalPlaces(8)
            }
        }
        return { freightUnitCost, lossUnitCost, movementId: line.movement.id }
    }

    /** Đơn đang chờ bù thì thử giữ lại ngay bằng tồn tự do; không chờ bù thì không làm gì. */
    async topUpIfAwaitingBackfill(tx: Prisma.TransactionClient, orderId: string, actor: SalesActor) {
        const awaiting = await tx.salesHoldReallocation.count({
            where: { donorSalesOrderId: orderId, status: { in: OPEN_HOLD_REALLOCATION_STATUSES } },
        })
        if (!awaiting) return null
        return this.reserveOrder(tx, orderId, actor)
    }

    /**
     * Đối chiếu "chờ bù" của đơn bị lấy hàng sau MỖI lần giữ lại (nhập kho, hủy đơn nhận,
     * "Giữ hàng lại", điều chỉnh…). Đặt ở đây vì reserveOrder là nơi duy nhất biết đích giữ
     * của từng dòng: dòng giữ mới là hàng bù (kèm giá vốn lô bù), còn phần chờ bù vượt quá
     * lượng đơn còn thiếu thì không cần bù nữa (đơn đã giảm lượng hoặc đã xuất xong).
     */
    private async settleHoldReallocations(
        tx: Prisma.TransactionClient,
        args: {
            orderId: string
            lines: Array<{ salesOrderLineId: string; shortageQty: Prisma.Decimal; freshLines: FreshHoldLine[] }>
            actor: SalesActor
        },
    ) {
        const open = await tx.salesHoldReallocation.findMany({
            where: { donorSalesOrderId: args.orderId, status: { in: OPEN_HOLD_REALLOCATION_STATUSES } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
        if (!open.length) return

        const settled: Array<{ reallocationNo: string; backfilledQty: string; waivedQty: string }> = []
        for (const line of args.lines) {
            // Phiếu lấy trước được bù trước.
            const state = open
                .filter((row) => row.donorSalesOrderLineId === line.salesOrderLineId)
                .map((row) => ({
                    row,
                    backfilled: new Prisma.Decimal(row.backfilledQty),
                    waived: new Prisma.Decimal(row.waivedQty),
                }))
            if (!state.length) continue
            const outstanding = (item: (typeof state)[number]) =>
                new Prisma.Decimal(item.row.takenQty).minus(item.backfilled).minus(item.waived)

            for (const fresh of line.freshLines) {
                let remaining = fresh.qty
                const cost = await this.lotUnitCost(tx, fresh.inventoryLotId, fresh.ownerPartyId)
                const transfer = await this.transferCost(tx, fresh.inventoryLotId, fresh.warehouseId, cost.unitCost)
                for (const item of state) {
                    if (!remaining.greaterThan(0)) break
                    const takeQty = Prisma.Decimal.min(remaining, outstanding(item))
                    if (!takeQty.greaterThan(0)) continue
                    await tx.salesHoldReallocationBackfill.create({
                        data: {
                            reallocationId: item.row.id,
                            warehouseId: fresh.warehouseId,
                            ownerPartyId: fresh.ownerPartyId,
                            inventoryLotId: fresh.inventoryLotId,
                            actualQty: takeQty,
                            unitCost: cost.unitCost.plus(transfer.freightUnitCost).plus(transfer.lossUnitCost),
                            freightUnitCost: transfer.freightUnitCost,
                            lossUnitCost: transfer.lossUnitCost,
                            sourceMovementId: transfer.movementId,
                            costIsProvisional: cost.isProvisional,
                            reservationLineId: fresh.reservationLineId,
                        },
                    })
                    item.backfilled = item.backfilled.plus(takeQty)
                    remaining = remaining.minus(takeQty)
                }
            }

            // Đơn không còn thiếu nhiều bằng lượng đang chờ bù → phần dư không cần bù nữa.
            let excess = state
                .reduce((sum, item) => sum.plus(outstanding(item)), new Prisma.Decimal(0))
                .minus(line.shortageQty)
            for (const item of [...state].reverse()) {
                if (!excess.greaterThan(0)) break
                const waiveQty = Prisma.Decimal.min(excess, outstanding(item))
                if (!waiveQty.greaterThan(0)) continue
                item.waived = item.waived.plus(waiveQty)
                excess = excess.minus(waiveQty)
            }

            for (const item of state) {
                if (item.backfilled.equals(item.row.backfilledQty) && item.waived.equals(item.row.waivedQty)) {
                    continue
                }
                const done = !outstanding(item).greaterThan(0)
                await tx.salesHoldReallocation.update({
                    where: { id: item.row.id },
                    data: {
                        backfilledQty: item.backfilled,
                        waivedQty: item.waived,
                        status: done
                            ? SalesHoldReallocationStatus.BACKFILLED
                            : SalesHoldReallocationStatus.PARTIALLY_BACKFILLED,
                        closedAt: done ? new Date() : null,
                        version: { increment: 1 },
                    },
                })
                settled.push({
                    reallocationNo: item.row.reallocationNo,
                    backfilledQty: item.backfilled.minus(item.row.backfilledQty).toString(),
                    waivedQty: item.waived.minus(item.row.waivedQty).toString(),
                })
            }
        }
        if (settled.length) {
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: args.orderId,
                eventType: 'HOLD_BACKFILL',
                actorId: args.actor.userId,
                metadata: { reallocations: settled } as unknown as Prisma.InputJsonObject,
            })
        }
    }

    /**
     * Đơn nhả hết lượng giữ (hủy hoặc trả về chờ duyệt): nếu nó là đơn bị lấy hàng thì phần
     * chờ bù không còn ý nghĩa; mọi kế hoạch lấy hàng chưa thực hiện dính tới đơn cũng bỏ.
     */
    private async closeHoldReallocationsOnRelease(tx: Prisma.TransactionClient, orderId: string) {
        const open = await tx.salesHoldReallocation.findMany({
            where: { donorSalesOrderId: orderId, status: { in: OPEN_HOLD_REALLOCATION_STATUSES } },
        })
        for (const row of open) {
            const outstanding = new Prisma.Decimal(row.takenQty).minus(row.backfilledQty).minus(row.waivedQty)
            await tx.salesHoldReallocation.update({
                where: { id: row.id },
                data: {
                    waivedQty: new Prisma.Decimal(row.waivedQty).plus(Prisma.Decimal.max(outstanding, 0)),
                    status: SalesHoldReallocationStatus.BACKFILLED,
                    closedAt: new Date(),
                    version: { increment: 1 },
                },
            })
        }
        await tx.salesHoldReallocation.updateMany({
            where: {
                status: SalesHoldReallocationStatus.PLANNED,
                OR: [{ donorSalesOrderId: orderId }, { recipientSalesOrderId: orderId }],
            },
            data: { status: SalesHoldReallocationStatus.CANCELLED, closedAt: new Date() },
        })
    }

    /**
     * Đơn lô: nhả phần giữ vượt quá lượng lô còn phải phục vụ (tổng − đã rút − đã điều chỉnh
     * giảm). Lượng đang giữ cho các lần rút đã duyệt vẫn tính vào "đã giữ" nhưng KHÔNG bao
     * giờ bị nhả ở đây — chỉ nhả ở phần giữ của chính đơn lô, lô nhập sau nhả trước.
     */
    async trimLotMaster(
        tx: Prisma.TransactionClient,
        args: { salesOrderLineId: string; idempotencyPrefix: string; actor: SalesActor; reason: string },
    ) {
        const position = await tx.salesLotPosition.findUnique({
            where: { salesOrderLineId: args.salesOrderLineId },
        })
        if (!position) return new Prisma.Decimal(0)
        const targetQty = Prisma.Decimal.max(
            new Prisma.Decimal(position.totalQty).minus(position.issuedQty).minus(position.adjustedQty),
            0,
        )
        const lines = await tx.inventoryReservationLine.findMany({
            where: {
                salesOrderLineId: args.salesOrderLineId,
                activeActualQty: { gt: 0 },
                reservation: {
                    status: {
                        in: [ReservationStatus.DRAFT, ReservationStatus.ACTIVE, ReservationStatus.PARTIALLY_RELEASED],
                    },
                },
            },
            include: {
                reservation: { select: { withdrawalRequestId: true } },
                lot: { select: { receivedAt: true } },
            },
            orderBy: [{ lot: { receivedAt: 'desc' } }, { lineNo: 'desc' }],
        })
        const held = lines.reduce((sum, line) => sum.plus(line.activeActualQty), new Prisma.Decimal(0))
        let excess = Prisma.Decimal.max(held.minus(targetQty), 0)
        let released = new Prisma.Decimal(0)
        for (const line of lines) {
            if (!excess.greaterThan(0)) break
            if (line.reservation.withdrawalRequestId) continue
            const releaseQty = Prisma.Decimal.min(excess, line.activeActualQty)
            const releaseV15 = line.activeV15Qty
                ? new Prisma.Decimal(line.activeV15Qty).mul(releaseQty).div(line.activeActualQty)
                : null
            await this.inventory.releaseReservationLine(tx, {
                reservationLineId: line.id,
                actualQty: releaseQty,
                v15Qty: releaseV15,
                idempotencyKey: `${args.idempotencyPrefix}:release:${line.id}`,
                occurredAt: new Date(),
                actorId: args.actor.userId,
                reason: args.reason,
            })
            excess = excess.minus(releaseQty)
            released = released.plus(releaseQty)
        }
        return released
    }

    /** Shrinks an approved order-line hold without rebuilding FIFO allocations from scratch. */
    async resizeOrderLine(
        tx: Prisma.TransactionClient,
        args: {
            salesOrderLineId: string
            targetQty: Prisma.Decimal
            adjustmentId: string
            actor: SalesActor
        },
    ) {
        const lines = await tx.inventoryReservationLine.findMany({
            where: {
                salesOrderLineId: args.salesOrderLineId,
                activeActualQty: { gt: 0 },
                reservation: { status: { in: [ReservationStatus.DRAFT, ReservationStatus.ACTIVE] } },
            },
            include: { lot: { select: { receivedAt: true } } },
            orderBy: [{ lot: { receivedAt: 'desc' } }, { lineNo: 'desc' }],
        })
        const held = lines.reduce(
            (sum, line) => sum.plus(line.activeActualQty),
            new Prisma.Decimal(0),
        )
        let excess = Prisma.Decimal.max(held.minus(args.targetQty), 0)
        for (const line of lines) {
            if (!excess.greaterThan(0)) break
            const releaseQty = Prisma.Decimal.min(excess, line.activeActualQty)
            const releaseV15 = line.activeV15Qty
                ? new Prisma.Decimal(line.activeV15Qty).mul(releaseQty).div(line.activeActualQty)
                : null
            await this.inventory.releaseReservationLine(tx, {
                reservationLineId: line.id,
                actualQty: releaseQty,
                v15Qty: releaseV15,
                idempotencyKey: `sales-adjustment:${args.adjustmentId}:release:${line.id}`,
                occurredAt: new Date(),
                actorId: args.actor.userId,
                reason: 'Giảm lượng giữ theo đơn điều chỉnh đã duyệt',
            })
            excess = excess.minus(releaseQty)
        }
        return { heldBefore: held, releasedQty: Prisma.Decimal.max(held.minus(args.targetQty), 0) }
    }
}
