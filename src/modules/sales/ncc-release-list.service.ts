import { Injectable } from '@nestjs/common'
import { Prisma, SalesOrderKind, SalesOrderStatus, SalesWithdrawalStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { PRICE_DOC_COMPANY } from 'src/modules/price-bulletins/templates/company-profile'

/** Gạch ngăn giữa các đơn trong đoạn chữ gửi kho, đúng như mẫu nhóm Zalo đang dùng. */
export const RELEASE_SEPARATOR = '-'.repeat(51)

/** Một chuyến cần kho NCC xuất: một đơn lẻ / lệnh rút lô tại một kho, một xe. */
export type ReleaseTrip = {
    sourceType: 'ORDER' | 'WITHDRAWAL'
    /** Id đơn bán (đơn lẻ) hoặc lệnh rút (đơn lô). */
    sourceId: string
    /** Đơn bán để mở xem; lệnh rút thì là đơn lô gốc. */
    salesOrderId: string | null
    docNo: string
    customerName: string
    /** Mã trạng thái gốc của đơn / lệnh rút. */
    status: string
    approved: boolean
    warehouse: { id: string; code: string; name: string }
    plate: string
    driver: string
    items: Array<{ productName: string; qty: number }>
    createdAt: Date
}

export type ReleaseOrder = Omit<ReleaseTrip, 'createdAt' | 'warehouse'> & {
    /** Số thứ tự "Đơn n" trong khối của kho. */
    no: number
    /** Trùng xe, tài xế, kho và danh sách hàng/số lượng (cùng thứ tự) với một đơn khác: chỉ cảnh báo. */
    duplicate: boolean
    duplicateWith: number[]
}

export type ReleaseGroup = {
    warehouse: { id: string; code: string; name: string }
    orders: ReleaseOrder[]
    duplicateCount: number
    text: string
}

/** Chờ duyệt + mọi trạng thái sau duyệt; bỏ nháp (trừ khi chọn), bị từ chối, đã hủy. */
const ORDER_STATUSES = Object.values(SalesOrderStatus).filter(
    (status) => !(['DRAFT', 'REJECTED', 'CANCELLED'] as SalesOrderStatus[]).includes(status),
)
const ORDER_UNAPPROVED: SalesOrderStatus[] = ['DRAFT', 'PENDING_REVIEW']
/** Lệnh rút còn NEED_SOURCE chưa gắn dòng đơn lô nên chưa biết mã TP hay NCC: không lấy. */
const WITHDRAWAL_STATUSES: SalesWithdrawalStatus[] = ['PENDING_REVIEW', 'APPROVED', 'RESERVED', 'WAREHOUSE_PROCESSING', 'ISSUED']
const WITHDRAWAL_UNAPPROVED: SalesWithdrawalStatus[] = ['DRAFT', 'PENDING_REVIEW']

const squash = (value: string) => value.trim().replace(/\s+/g, ' ').toLocaleUpperCase('vi')
const plateKey = (value: string) => squash(value).replace(/[^0-9A-Z]/g, '')

/** 8394 → "8.394"; số lẻ giữ tối đa 3 chữ số sau dấu phẩy. */
export function formatReleaseQty(qty: number) {
    return new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 3 }).format(qty)
}

/** Tên kho in trong tin nhắn: "Hải Linh HP" → "Kho Hải Linh HP" như mẫu kho đang dùng. */
export function releaseWarehouseName(name: string) {
    const trimmed = name.trim()
    return /^kho\s/i.test(trimmed) ? trimmed : `Kho ${trimmed}`
}

export function formatReleaseDate(day: string) {
    const [year, month, date] = day.split('-')
    return `${date}/${month}/${year}`
}

/**
 * Chia chuyến theo kho, đánh số "Đơn n" theo thứ tự nhập, đánh dấu đơn trùng và dựng đoạn chữ copy.
 * Trùng = cùng xe (bỏ dấu, khoảng trắng), tài xế, kho và cùng danh sách mặt hàng + số lượng theo đúng thứ tự.
 */
export function buildReleaseGroups(trips: ReleaseTrip[], day: string, companyName: string): ReleaseGroup[] {
    const byWarehouse = new Map<string, ReleaseTrip[]>()
    for (const trip of [...trips].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.docNo.localeCompare(b.docNo))) {
        const list = byWarehouse.get(trip.warehouse.id) ?? []
        list.push(trip)
        byWarehouse.set(trip.warehouse.id, list)
    }

    const groups: ReleaseGroup[] = []
    for (const list of byWarehouse.values()) {
        const warehouse = { ...list[0].warehouse, name: releaseWarehouseName(list[0].warehouse.name) }
        const orders: ReleaseOrder[] = list.map(({ createdAt: _createdAt, warehouse: _warehouse, ...trip }, index) => ({
            ...trip,
            no: index + 1,
            duplicate: false,
            duplicateWith: [],
        }))
        const signature = (order: ReleaseOrder) =>
            [plateKey(order.plate), squash(order.driver), ...order.items.map((item) => `${squash(item.productName)}=${item.qty}`)].join('|')
        const bySignature = new Map<string, ReleaseOrder[]>()
        for (const order of orders) {
            const key = signature(order)
            bySignature.set(key, [...(bySignature.get(key) ?? []), order])
        }
        for (const same of bySignature.values()) {
            if (same.length < 2) continue
            for (const order of same) {
                order.duplicate = true
                order.duplicateWith = same.filter((other) => other !== order).map((other) => other.no)
            }
        }

        const blocks = orders.map((order) =>
            [
                `Đơn ${order.no}`,
                `BKS: ${order.plate}`,
                `Lái xe: ${order.driver}`,
                ...order.items.map((item) => `${item.productName}: ${formatReleaseQty(item.qty)}`),
                warehouse.name,
                RELEASE_SEPARATOR,
            ].join('\n'),
        )
        groups.push({
            warehouse,
            orders,
            duplicateCount: orders.filter((order) => order.duplicate).length,
            text: [companyName, formatReleaseDate(day), '', ...blocks].join('\n'),
        })
    }
    return groups.sort((a, b) => a.warehouse.name.localeCompare(b.warehouse.name, 'vi'))
}

/**
 * Lệnh xuất cho đơn mã NCC: các chuyến kho NCC phải xuất cho xe khách trong một ngày, để Kinh doanh
 * copy gửi nhóm Zalo của kho. Chỉ đọc, gồm cả đơn chưa duyệt.
 * - Đơn lẻ / mua bán trong ngày: dòng nguồn NCC theo ngày đơn; mỗi kho xuất + xe + tài xế là một chuyến.
 * - Đơn lô: mỗi lệnh rút theo ngày rút, lấy dòng rút từ phần hàng mã NCC của đơn lô.
 */
@Injectable()
export class NccReleaseListService {
    constructor(private readonly prisma: PrismaService) {}

    async list(query: { date: string; warehouseId?: string; includeDraft?: boolean }) {
        const day = new Date(`${query.date}T00:00:00.000Z`)
        const [orderTrips, withdrawalTrips] = await Promise.all([
            this.orderTrips(day, query),
            this.withdrawalTrips(day, query),
        ])
        return {
            date: query.date,
            groups: buildReleaseGroups([...orderTrips, ...withdrawalTrips], query.date, PRICE_DOC_COMPANY.chatName),
        }
    }

    private async orderTrips(day: Date, query: { warehouseId?: string; includeDraft?: boolean }): Promise<ReleaseTrip[]> {
        const lineWhere: Prisma.SalesOrderLineWhereInput = { supplySource: 'NCC' }
        const orders = await this.prisma.salesOrder.findMany({
            where: {
                kind: { in: [SalesOrderKind.SINGLE, SalesOrderKind.DAY_TRADE] },
                orderDate: day,
                mergedIntoOrderId: null,
                status: { in: query.includeDraft ? [...ORDER_STATUSES, 'DRAFT'] : ORDER_STATUSES },
                lines: { some: lineWhere },
            },
            select: {
                id: true,
                orderNo: true,
                status: true,
                createdAt: true,
                transportVehiclePlate: true,
                transportDriverName: true,
                customer: { select: { name: true } },
                lines: {
                    where: lineWhere,
                    orderBy: { lineNo: 'asc' },
                    select: {
                        orderedActualQty: true,
                        vehiclePlate: true,
                        driverName: true,
                        product: { select: { name: true } },
                        issueWarehouse: { select: { id: true, code: true, name: true } },
                        receivingWarehouse: { select: { id: true, code: true, name: true } },
                    },
                },
            },
        })

        const trips: ReleaseTrip[] = []
        for (const order of orders) {
            const byTrip = new Map<string, ReleaseTrip>()
            for (const line of order.lines) {
                const warehouse = line.issueWarehouse ?? line.receivingWarehouse
                if (!warehouse || (query.warehouseId && warehouse.id !== query.warehouseId)) continue
                const plate = (line.vehiclePlate ?? order.transportVehiclePlate ?? '').trim()
                const driver = (line.driverName ?? order.transportDriverName ?? '').trim()
                const key = `${warehouse.id}|${plateKey(plate)}|${squash(driver)}`
                let trip = byTrip.get(key)
                if (!trip) {
                    trip = {
                        sourceType: 'ORDER',
                        sourceId: order.id,
                        salesOrderId: order.id,
                        docNo: order.orderNo,
                        customerName: order.customer.name,
                        status: order.status,
                        approved: !ORDER_UNAPPROVED.includes(order.status),
                        warehouse,
                        plate,
                        driver,
                        items: [],
                        createdAt: order.createdAt,
                    }
                    byTrip.set(key, trip)
                }
                addItem(trip, line.product.name, Number(line.orderedActualQty))
            }
            trips.push(...byTrip.values())
        }
        return trips
    }

    private async withdrawalTrips(day: Date, query: { warehouseId?: string; includeDraft?: boolean }): Promise<ReleaseTrip[]> {
        const lineWhere: Prisma.SalesLotWithdrawalRequestLineWhereInput = {
            orderLine: { supplySource: 'NCC' },
            ...(query.warehouseId ? { warehouseId: query.warehouseId } : {}),
        }
        const requests = await this.prisma.salesLotWithdrawalRequest.findMany({
            where: {
                requestDate: day,
                status: { in: query.includeDraft ? [...WITHDRAWAL_STATUSES, 'DRAFT'] : WITHDRAWAL_STATUSES },
                lines: { some: lineWhere },
            },
            select: {
                id: true,
                requestNo: true,
                status: true,
                createdAt: true,
                salesOrderId: true,
                vehiclePlate: true,
                driverName: true,
                vehicle: { select: { licensePlate: true } },
                driver: { select: { fullName: true } },
                customer: { select: { name: true } },
                lines: {
                    where: lineWhere,
                    orderBy: { lineNo: 'asc' },
                    select: {
                        requestedQty: true,
                        product: { select: { name: true } },
                        warehouse: { select: { id: true, code: true, name: true } },
                    },
                },
            },
        })

        const trips: ReleaseTrip[] = []
        for (const request of requests) {
            const byWarehouse = new Map<string, ReleaseTrip>()
            for (const line of request.lines) {
                let trip = byWarehouse.get(line.warehouse.id)
                if (!trip) {
                    trip = {
                        sourceType: 'WITHDRAWAL',
                        sourceId: request.id,
                        salesOrderId: request.salesOrderId,
                        docNo: request.requestNo,
                        customerName: request.customer.name,
                        status: request.status,
                        approved: !WITHDRAWAL_UNAPPROVED.includes(request.status),
                        warehouse: line.warehouse,
                        plate: (request.vehiclePlate ?? request.vehicle?.licensePlate ?? '').trim(),
                        driver: (request.driverName ?? request.driver?.fullName ?? '').trim(),
                        items: [],
                        createdAt: request.createdAt,
                    }
                    byWarehouse.set(line.warehouse.id, trip)
                }
                addItem(trip, line.product.name, Number(line.requestedQty))
            }
            trips.push(...byWarehouse.values())
        }
        return trips
    }
}

/** Cùng mặt hàng trên một chuyến (hai dòng đơn) thì cộng dồn, giữ vị trí lần đầu xuất hiện. */
function addItem(trip: ReleaseTrip, productName: string, qty: number) {
    const existing = trip.items.find((item) => item.productName === productName)
    if (existing) existing.qty += qty
    else trip.items.push({ productName, qty })
}
