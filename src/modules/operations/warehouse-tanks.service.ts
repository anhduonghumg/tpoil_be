import { Injectable } from '@nestjs/common'
import { Prisma, RestrictionStatus, SalesOrderKind } from '@prisma/client'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { productShortName } from './daily-stock-report.service'

/** Mức xuất bình quân tính trên số ngày này. */
export const TANK_ISSUE_DAYS = 30
const EPSILON = 0.0005

const num = (value: Prisma.Decimal | number | null | undefined) => Number(value ?? 0)
const round = (value: number) => Math.round(value * 1000) / 1000
const dayKey = (value: Date | null | undefined) => (value ? new Date(value.getTime() + 7 * 3_600_000).toISOString().slice(0, 10) : null)
/** Cột DATE của Postgres: Prisma trả về nửa đêm UTC. */
const dateColumnKey = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : null)

export type TankParts = {
    onHand: number
    /** Khả dụng: bán được và xuất được. */
    available: number
    /** Chờ mở xuất, chưa có đơn giữ: bán được, chưa xuất được. */
    awaiting: number
    /** Giữ cho đơn trên hàng đã mở xuất: không bán, xuất được. */
    reservedReady: number
    /** Giữ cho đơn trên hàng chờ mở xuất: không bán, chưa xuất được. */
    reservedAwaiting: number
    /** Hàng lô khách gửi. */
    consigned: number
    blocked: number
}
const PART_KEYS = ['onHand', 'available', 'awaiting', 'reservedReady', 'reservedAwaiting', 'consigned', 'blocked'] as const
const emptyParts = (): TankParts => ({ onHand: 0, available: 0, awaiting: 0, reservedReady: 0, reservedAwaiting: 0, consigned: 0, blocked: 0 })

type LotSplit = ReturnType<InventoryCoreService['splitLot']>
const partsOf = (state: LotSplit): TankParts => ({
    onHand: num(state.onHandQty),
    available: num(state.availableQty),
    awaiting: num(state.awaitingIssueReleaseQty),
    reservedReady: num(state.reservedOrderQty.minus(state.reservedOrderAwaitingReleaseQty)),
    reservedAwaiting: num(state.reservedOrderAwaitingReleaseQty),
    consigned: num(state.customerConsignedQty),
    blocked: num(state.blockedQty),
})

export type TankDetailGroup = 'available' | 'awaiting' | 'reservedReady' | 'reservedAwaiting' | 'consigned' | 'blocked'
export type TankDetailItem = {
    key: string
    kind: 'STOCK_LOT' | 'ORDER' | 'WITHDRAWAL' | 'MANUAL' | 'BLOCK'
    title: string
    qty: number
    product: string
    customer: { code: string; name: string } | null
    supplier: string | null
    date: string | null
    vehicle: string | null
    note: string | null
    salesOrderId: string | null
}

/**
 * Chia phần giữ của một lô thành "xuất được" và "chờ mở xuất": đơn giữ trước được tính trên hàng đã
 * mở xuất trước. Tổng hai phần luôn khớp số của lô; thứ tự chỉ để chỉ ra đơn nào đang phải chờ.
 */
export function splitReservations<T extends { qty: number; reservedAt: Date }>(lines: T[], awaitingQty: number) {
    const sorted = [...lines].sort((a, b) => a.reservedAt.getTime() - b.reservedAt.getTime())
    const total = sorted.reduce((sum, line) => sum + line.qty, 0)
    let ready = Math.max(0, total - awaitingQty)
    return sorted.map((line) => {
        const readyQty = Math.min(line.qty, ready)
        ready -= readyQty
        return { line, ready: round(readyQty), awaiting: round(line.qty - readyQty) }
    })
}

/**
 * "Bồn kho": mỗi kho một bồn, mỗi mặt hàng một ngăn, mỗi ngăn chia theo được bán / được xuất / không
 * được bán. Mọi con số lấy từ `InventoryCoreService.lotStates` nên khớp màn Tồn kho kinh doanh, và
 * chi tiết bấm vào cộng lại đúng số trên bồn. Chỉ có nghĩa tại thời điểm tải.
 */
@Injectable()
export class WarehouseTanksService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly inventory: InventoryCoreService,
    ) {}

    private async ownPartyIds() {
        const rows = await this.prisma.legalEntity.findMany({ select: { partyId: true } })
        return rows.map((row) => row.partyId)
    }

    async overview() {
        const generatedAt = new Date()
        const ownerPartyIds = await this.ownPartyIds()
        const [lots, negatives, issued] = await Promise.all([
            this.inventory.lotStates(this.prisma, { ownerPartyIds }),
            // Tồn âm không vẽ được vào bồn: báo riêng để không biến mất.
            this.prisma.stockBalance.findMany({
                where: { ownerPartyId: { in: ownerPartyIds }, actualQty: { lt: 0 } },
                select: {
                    actualQty: true,
                    warehouse: { select: { id: true, name: true } },
                    product: { select: { id: true, code: true, name: true } },
                },
            }),
            this.prisma.$queryRaw<Array<{ warehouseId: string; productId: string; qty: Prisma.Decimal }>>(Prisma.sql`
                SELECT d."warehouseId", ol."productId", SUM(l."actualQty") AS qty
                FROM "SalesDeliveryLine" l
                JOIN "SalesDelivery" d ON d.id = l."salesDeliveryId"
                JOIN "SalesOrderLine" ol ON ol.id = l."salesOrderLineId"
                WHERE d.status = 'POSTED' AND d."deliveredAt" >= ${new Date(generatedAt.getTime() - TANK_ISSUE_DAYS * 86_400_000)}
                GROUP BY 1, 2
            `),
        ])

        const cells = new Map<string, { warehouseId: string; productId: string; parts: TankParts }>()
        for (const lot of lots) {
            const key = `${lot.warehouseId}:${lot.productId}`
            const cell = cells.get(key) ?? { warehouseId: lot.warehouseId, productId: lot.productId, parts: emptyParts() }
            const parts = partsOf(lot.state)
            for (const field of PART_KEYS) cell.parts[field] += parts[field]
            cells.set(key, cell)
        }
        const [warehouses, products] = await Promise.all([
            this.prisma.warehouse.findMany({
                where: { id: { in: [...new Set([...cells.values()].map((cell) => cell.warehouseId))] } },
                select: { id: true, code: true, name: true, area: { select: { id: true, name: true } } },
            }),
            this.prisma.product.findMany({
                where: { id: { in: [...new Set([...cells.values()].map((cell) => cell.productId))] } },
                select: { id: true, code: true, name: true, uom: true },
            }),
        ])
        const productById = new Map(products.map((product) => [product.id, product]))
        const issuedByCell = new Map(issued.map((row) => [`${row.warehouseId}:${row.productId}`, num(row.qty)]))

        const tanks = warehouses
            .map((warehouse) => {
                const rows = [...cells.values()]
                    .filter((cell) => cell.warehouseId === warehouse.id)
                    .flatMap((cell) => {
                        const product = productById.get(cell.productId)
                        const parts = Object.fromEntries(PART_KEYS.map((field) => [field, round(cell.parts[field])])) as TankParts
                        if (!product || PART_KEYS.every((field) => Math.abs(parts[field]) < EPSILON)) return []
                        const sellable = round(parts.available + parts.awaiting)
                        const dailyIssue = (issuedByCell.get(`${warehouse.id}:${product.id}`) ?? 0) / TANK_ISSUE_DAYS
                        const committed = parts.reservedReady + parts.reservedAwaiting + parts.consigned + parts.blocked
                        return [
                            {
                                product: { id: product.id, code: product.code, name: product.name, shortName: productShortName(product.name, product.code), uom: product.uom },
                                parts,
                                sellable,
                                issuable: round(parts.available + parts.reservedReady),
                                held: round(committed),
                                /** Giữ/khóa nhiều hơn hàng đang có: phần hứa vượt tồn. */
                                overCommitted: Math.max(0, round(sellable + committed - parts.onHand)),
                                dailyIssue: round(dailyIssue),
                                /** null = 30 ngày qua không xuất nên chưa nói được đủ mấy ngày. */
                                coverDays: dailyIssue > 0 ? sellable / dailyIssue : null,
                            },
                        ]
                    })
                    .sort((a, b) => b.parts.onHand - a.parts.onHand || a.product.code.localeCompare(b.product.code))
                return { warehouse: { id: warehouse.id, code: warehouse.code, name: warehouse.name, areaName: warehouse.area?.name ?? null }, rows }
            })
            .filter((tank) => tank.rows.length)
        // Kho có mặt hàng sắp hết đứng trước, rồi tới kho nhiều hàng.
        const worst = (tank: (typeof tanks)[number]) => Math.min(...tank.rows.map((row) => row.coverDays ?? Number.POSITIVE_INFINITY))
        const stock = (tank: (typeof tanks)[number]) => tank.rows.reduce((sum, row) => sum + row.parts.onHand, 0)
        tanks.sort((a, b) => {
            const left = worst(a)
            const right = worst(b)
            return left !== right ? (left < right ? -1 : 1) : stock(b) - stock(a)
        })
        return {
            generatedAt: generatedAt.toISOString(),
            issueDays: TANK_ISSUE_DAYS,
            tanks,
            negatives: negatives.map((row) => ({
                warehouse: row.warehouse,
                product: { id: row.product.id, shortName: productShortName(row.product.name, row.product.code) },
                qty: num(row.actualQty),
            })),
        }
    }

    /** Đứng sau mỗi con số trên bồn: lô nào, đơn nào, của khách nào, vì sao khóa. */
    async details(args: { warehouseId: string; productId?: string; permissions: string[] }) {
        const has = (code: string) => args.permissions.includes('system.rbac.admin') || args.permissions.includes(code)
        const canOpenOrder = has(PERMISSIONS.sales.view)
        // Kho xác nhận xuất vốn đã thấy tên khách trên lệnh xuất.
        const canSeeCustomer = canOpenOrder || has(PERMISSIONS.sales.deliveryConfirm)

        const ownerPartyIds = await this.ownPartyIds()
        const where = {
            warehouseId: args.warehouseId,
            ownerPartyId: { in: ownerPartyIds },
            ...(args.productId ? { productId: args.productId } : {}),
        }
        const party = { select: { code: true, name: true } } as const
        const [lots, reservations, blocks] = await Promise.all([
            this.inventory.lotStates(this.prisma, {
                warehouseIds: [args.warehouseId],
                ownerPartyIds,
                ...(args.productId ? { productIds: [args.productId] } : {}),
            }),
            this.prisma.inventoryReservationLine.findMany({
                where: { ...where, activeActualQty: { gt: 0 } },
                select: {
                    id: true,
                    inventoryLotId: true,
                    productId: true,
                    ownerPartyId: true,
                    activeActualQty: true,
                    withdrawalRequestLineId: true,
                    salesOrderLine: { select: { vehiclePlate: true } },
                    withdrawalRequestLine: { select: { request: { select: { requestNo: true, requestDate: true, vehiclePlate: true, customer: party, salesOrderId: true } } } },
                    reservation: {
                        select: {
                            reservationNo: true,
                            reservedAt: true,
                            manualReference: true,
                            note: true,
                            withdrawalRequestId: true,
                            customer: party,
                            withdrawalRequest: { select: { requestNo: true, requestDate: true, vehiclePlate: true, customer: party, salesOrderId: true } },
                            salesOrder: { select: { id: true, orderNo: true, orderDate: true, kind: true, customer: party } },
                        },
                    },
                },
            }),
            this.prisma.inventoryBlock.findMany({
                where: { ...where, status: { in: [RestrictionStatus.ACTIVE, RestrictionStatus.PARTIALLY_RELEASED] }, activeActualQty: { gt: 0 } },
                select: { id: true, blockNo: true, productId: true, activeActualQty: true, reasonCode: true, createdAt: true, variance: { select: { explanation: true } } },
                orderBy: { createdAt: 'asc' },
            }),
        ])
        const lotIds = lots.flatMap((lot) => (lot.inventoryLotId ? [lot.inventoryLotId] : []))
        const productIds = [...new Set([...lots.map((lot) => lot.productId), ...reservations.map((row) => row.productId), ...blocks.map((row) => row.productId)])]
        const [lotInfos, products] = await Promise.all([
            this.prisma.inventoryLot.findMany({
                where: { id: { in: lotIds } },
                select: { id: true, lotNo: true, receivedAt: true, releaseCode: true, supplier: party },
            }),
            this.prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, code: true, name: true } }),
        ])
        const lotById = new Map(lotInfos.map((lot) => [lot.id, lot]))
        const nameOf = new Map(products.map((product) => [product.id, productShortName(product.name, product.code)]))
        const groups: Record<TankDetailGroup, TankDetailItem[]> = { available: [], awaiting: [], reservedReady: [], reservedAwaiting: [], consigned: [], blocked: [] }
        const push = (group: TankDetailGroup, item: Omit<TankDetailItem, 'qty'>, qty: number) => {
            if (qty >= EPSILON) groups[group].push({ ...item, qty: round(qty) })
        }

        const lotKey = (row: { inventoryLotId: string | null; productId: string; ownerPartyId: string }) => `${row.productId}:${row.ownerPartyId}:${row.inventoryLotId ?? '-'}`
        const orderLines = new Map<string, Array<{ qty: number; reservedAt: Date; item: Omit<TankDetailItem, 'qty'> }>>()
        for (const row of reservations) {
            const { reservation } = row
            const request = row.withdrawalRequestLine?.request ?? reservation.withdrawalRequest
            const order = reservation.salesOrder
            const customer = request?.customer ?? order?.customer ?? reservation.customer
            const item: Omit<TankDetailItem, 'qty'> = {
                key: row.id,
                kind: request ? 'WITHDRAWAL' : order ? 'ORDER' : 'MANUAL',
                title: request?.requestNo ?? order?.orderNo ?? reservation.manualReference ?? reservation.reservationNo,
                product: nameOf.get(row.productId) ?? '',
                customer: canSeeCustomer && customer ? { code: customer.code, name: customer.name } : null,
                supplier: null,
                date: request ? dateColumnKey(request.requestDate) : order ? dateColumnKey(order.orderDate) : dayKey(reservation.reservedAt),
                vehicle: request?.vehiclePlate ?? row.salesOrderLine?.vehiclePlate ?? null,
                note: request || order ? null : reservation.note,
                salesOrderId: canOpenOrder ? (order?.id ?? request?.salesOrderId ?? null) : null,
            }
            // Cùng điều kiện "hàng khách gửi" với InventoryCoreService.lotStates.
            const consigned = order?.kind === SalesOrderKind.LOT && !reservation.withdrawalRequestId && !row.withdrawalRequestLineId
            const qty = num(row.activeActualQty)
            if (consigned) push('consigned', item, qty)
            else orderLines.set(lotKey(row), [...(orderLines.get(lotKey(row)) ?? []), { qty, reservedAt: reservation.reservedAt, item }])
        }
        for (const lot of lots) {
            const parts = partsOf(lot.state)
            const info = lot.inventoryLotId ? lotById.get(lot.inventoryLotId) : null
            const stockItem: Omit<TankDetailItem, 'qty'> = {
                key: lotKey(lot),
                kind: 'STOCK_LOT',
                title: info ? `Lô ${info.lotNo}` : 'Chưa gắn lô',
                product: nameOf.get(lot.productId) ?? '',
                customer: null,
                supplier: info?.supplier ? info.supplier.code : null,
                date: dayKey(info?.receivedAt),
                vehicle: null,
                note: info?.releaseCode ? `Mã ${info.releaseCode}` : null,
                salesOrderId: null,
            }
            push('available', stockItem, parts.available)
            push('awaiting', stockItem, parts.awaiting)
            for (const { line, ready, awaiting } of splitReservations(orderLines.get(lotKey(lot)) ?? [], parts.reservedAwaiting)) {
                push('reservedReady', line.item, ready)
                push('reservedAwaiting', line.item, awaiting)
            }
        }
        for (const row of blocks)
            push(
                'blocked',
                {
                    key: row.id,
                    kind: 'BLOCK',
                    title: row.blockNo,
                    product: nameOf.get(row.productId) ?? '',
                    customer: null,
                    supplier: null,
                    date: dayKey(row.createdAt),
                    vehicle: null,
                    note: row.variance?.explanation?.trim() || row.reasonCode,
                    salesOrderId: null,
                },
                num(row.activeActualQty),
            )

        // Một đơn giữ trên nhiều lô vẫn là một dòng.
        const merged = Object.fromEntries(
            (Object.keys(groups) as TankDetailGroup[]).map((group) => {
                const rows = new Map<string, TankDetailItem>()
                for (const item of groups[group]) {
                    const key = `${item.kind}:${item.title}:${item.product}:${item.vehicle ?? ''}`
                    const current = rows.get(key)
                    if (current) current.qty = round(current.qty + item.qty)
                    else rows.set(key, { ...item })
                }
                return [group, [...rows.values()].sort((a, b) => b.qty - a.qty)]
            }),
        ) as Record<TankDetailGroup, TankDetailItem[]>
        return { groups: merged, canSeeCustomer }
    }
}
