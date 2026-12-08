import { Injectable } from '@nestjs/common'
import { Prisma, SalesApprovalStatus, SalesDeliveryStatus, SalesOrderKind, SalesOrderSupplySource, SalesReturnStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'

/** Giờ Việt Nam: mốc ngày của lệnh xuất/trả hàng tính theo ngày ở VN, không theo UTC. */
const VN_OFFSET_MS = 7 * 60 * 60 * 1000
export const vnDay = (date: Date) => new Date(date.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10)

/**
 * Một phát sinh làm thay đổi hàng khách gửi.
 * - side PURCHASED: khách mua lô (+) hoặc điều chỉnh lô được duyệt (−).
 * - side DELIVERED: khách rút hàng (+) hoặc trả lại hàng đã rút (−).
 * Hàng gửi còn lại = Σ PURCHASED − Σ DELIVERED.
 */
export type ConsignmentEvent = {
    customerPartyId: string
    productId: string
    productName: string
    /** Ngày nghiệp vụ VN, dạng YYYY-MM-DD. */
    day: string
    side: 'PURCHASED' | 'DELIVERED'
    qty: number
    /** Nguồn hàng của dòng đơn lô: mã TP (thương phẩm) hay mã NCC. */
    supplySource: SalesOrderSupplySource
    /** Pháp nhân bán trên đơn lô (chỉ có ở phát sinh mua). */
    legalEntityId?: string
    /** Thông tin chuyến hàng (chỉ có ở phát sinh rút / trả lại). */
    trip?: { vehiclePlate: string; driverName: string; warehouseName: string; isReturn: boolean; orderNo: string }
}

/**
 * Nguồn số duy nhất cho hàng khách gửi (đơn lô đã mua nhưng chưa rút) theo ngày.
 * Dùng chung cho Bảng kê hàng gửi theo tháng và Báo cáo tồn hằng ngày để hai nơi luôn ra
 * cùng một con số.
 *
 * - Mua bán   = đơn lô đã duyệt theo ngày đơn − điều chỉnh lô được duyệt theo ngày duyệt.
 * - Giao nhận = lượng thực xuất của lệnh rút lô đã ghi sổ − hàng trả lại.
 */
@Injectable()
export class ConsignmentLedgerService {
    constructor(private readonly prisma: PrismaService) {}

    async events(filter: { customerPartyId?: string } = {}): Promise<ConsignmentEvent[]> {
        const lotOrderFilter: Prisma.SalesOrderWhereInput = {
            kind: SalesOrderKind.LOT,
            ...(filter.customerPartyId ? { customerPartyId: filter.customerPartyId } : {}),
            status: { notIn: ['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'CANCELLED'] },
        }

        const [positions, adjustments, deliveries, returns] = await Promise.all([
            this.prisma.salesLotPosition.findMany({
                where: { orderLine: { salesOrder: lotOrderFilter } },
                select: {
                    totalQty: true,
                    orderLine: {
                        select: {
                            productId: true,
                            supplySource: true,
                            product: { select: { name: true } },
                            salesOrder: { select: { orderDate: true, legalEntityId: true, customerPartyId: true } },
                        },
                    },
                },
            }),
            this.prisma.salesLotAdjustment.findMany({
                where: { status: SalesApprovalStatus.APPROVED, position: { orderLine: { salesOrder: lotOrderFilter } } },
                select: {
                    qty: true,
                    decidedAt: true,
                    createdAt: true,
                    position: {
                        select: {
                            orderLine: {
                                select: {
                                    productId: true,
                                    supplySource: true,
                                    product: { select: { name: true } },
                                    salesOrder: { select: { customerPartyId: true } },
                                },
                            },
                        },
                    },
                },
            }),
            this.prisma.salesDelivery.findMany({
                where: { withdrawalRequestId: { not: null }, status: SalesDeliveryStatus.POSTED, salesOrder: lotOrderFilter },
                select: {
                    deliveredAt: true,
                    confirmedAt: true,
                    updatedAt: true,
                    vehiclePlate: true,
                    driverName: true,
                    vehicle: { select: { licensePlate: true } },
                    driver: { select: { fullName: true } },
                    warehouse: { select: { name: true } },
                    salesOrder: { select: { customerPartyId: true, orderNo: true } },
                    lines: {
                        orderBy: { lineNo: 'asc' },
                        select: { actualQty: true, orderLine: { select: { productId: true, supplySource: true, product: { select: { name: true } } } } },
                    },
                },
            }),
            this.prisma.salesReturn.findMany({
                where: { status: SalesReturnStatus.POSTED, delivery: { withdrawalRequestId: { not: null } }, salesOrder: lotOrderFilter },
                select: {
                    receivedAt: true,
                    confirmedAt: true,
                    warehouse: { select: { name: true } },
                    salesOrder: { select: { customerPartyId: true, orderNo: true } },
                    delivery: { select: { vehiclePlate: true, driverName: true } },
                    lines: { select: { actualQty: true, orderLine: { select: { productId: true, supplySource: true, product: { select: { name: true } } } } } },
                },
            }),
        ])

        const events: ConsignmentEvent[] = []
        for (const position of positions) {
            const order = position.orderLine.salesOrder
            events.push({
                customerPartyId: order.customerPartyId,
                productId: position.orderLine.productId,
                productName: position.orderLine.product.name,
                // Ngày đơn là ngày lịch (không giờ), lấy thẳng phần ngày.
                day: order.orderDate.toISOString().slice(0, 10),
                side: 'PURCHASED',
                qty: Number(position.totalQty),
                supplySource: position.orderLine.supplySource,
                legalEntityId: order.legalEntityId,
            })
        }
        for (const adjustment of adjustments) {
            const line = adjustment.position.orderLine
            events.push({
                customerPartyId: line.salesOrder.customerPartyId,
                productId: line.productId,
                productName: line.product.name,
                day: vnDay(adjustment.decidedAt ?? adjustment.createdAt),
                side: 'PURCHASED',
                qty: -Number(adjustment.qty),
                supplySource: line.supplySource,
            })
        }
        for (const delivery of deliveries) {
            const day = vnDay(delivery.deliveredAt ?? delivery.confirmedAt ?? delivery.updatedAt)
            for (const line of delivery.lines) {
                const qty = Number(line.actualQty ?? 0)
                if (!qty) continue
                events.push({
                    customerPartyId: delivery.salesOrder.customerPartyId,
                    productId: line.orderLine.productId,
                    productName: line.orderLine.product.name,
                    day,
                    side: 'DELIVERED',
                    qty,
                    supplySource: line.orderLine.supplySource,
                    trip: {
                        vehiclePlate: delivery.vehiclePlate ?? delivery.vehicle?.licensePlate ?? '',
                        driverName: delivery.driverName ?? delivery.driver?.fullName ?? '',
                        warehouseName: delivery.warehouse.name,
                        isReturn: false,
                        orderNo: delivery.salesOrder.orderNo,
                    },
                })
            }
        }
        // Hàng trả lại giảm lượng đã giao (khách trả về kho thì hàng gửi tăng lại).
        for (const salesReturn of returns) {
            const at = salesReturn.receivedAt ?? salesReturn.confirmedAt
            if (!at) continue
            const day = vnDay(at)
            for (const line of salesReturn.lines) {
                const qty = Number(line.actualQty ?? 0)
                if (!qty) continue
                events.push({
                    customerPartyId: salesReturn.salesOrder.customerPartyId,
                    productId: line.orderLine.productId,
                    productName: line.orderLine.product.name,
                    day,
                    side: 'DELIVERED',
                    qty: -qty,
                    supplySource: line.orderLine.supplySource,
                    trip: {
                        vehiclePlate: salesReturn.delivery.vehiclePlate ?? '',
                        driverName: salesReturn.delivery.driverName ?? '',
                        warehouseName: salesReturn.warehouse.name,
                        isReturn: true,
                        orderNo: salesReturn.salesOrder.orderNo,
                    },
                })
            }
        }
        return events
    }
}
