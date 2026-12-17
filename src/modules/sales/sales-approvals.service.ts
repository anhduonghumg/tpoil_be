import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common'
import { SalesQuotaService } from './sales-quota.service'
import {
    Prisma,
    SalesApprovalStatus,
    SalesApprovalType,
    SalesDeliveryStatus,
    SalesOrderKind,
    SalesOrderStatus,
    SalesOrderSupplySource,
    SalesWithdrawalStatus,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { SALES_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import {
    APPROVAL_TYPE_LABELS,
    APPROVAL_TYPE_PERMISSIONS,
    SalesActor,
    SalesOrderWorkflowService,
} from './sales-order-workflow.service'
import { salesApprovalTaskTargets, transportTaskTarget } from './sales-work-items'
import { ListSalesApprovalsQueryDto } from './dto/sales-order.dto'
import { SalesReservationService } from './sales-reservation.service'
import { SalesWithdrawalsService } from './sales-withdrawals.service'
import { SalesHoldReallocationService } from './sales-hold-reallocation.service'
import { SalesDeliveriesService } from './sales-deliveries.service'
import { salesLineNetAmount, salesLineNetUnitPrice } from './sales-order-amount'

/**
 * Khoảng ngày cho cột @db.Date: giá trị lưu là 00:00 UTC nên cả hai đầu đều lấy
 * đúng mốc nửa đêm của ngày người dùng chọn — dùng lte thì ngày cuối vẫn nằm trong.
 */
function buildDateRange(from?: string, to?: string): Prisma.DateTimeFilter | undefined {
    const parse = (value?: string) => {
        if (!value) return undefined
        const date = new Date(`${value.slice(0, 10)}T00:00:00.000Z`)
        return Number.isNaN(date.getTime()) ? undefined : date
    }
    const gte = parse(from)
    const lte = parse(to)
    if (!gte && !lte) return undefined
    return { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) }
}

/** Parallel per-department approval handling (spec v1.2 §3.5, §7). */
@Injectable()
export class SalesApprovalsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly workflow: SalesOrderWorkflowService,
        private readonly events: SalesWorkflowEventsService,
        private readonly notificationOutbox: NotificationOutboxService,
        private readonly reservations: SalesReservationService,
        private readonly withdrawals: SalesWithdrawalsService,
        private readonly holdReallocations: SalesHoldReallocationService,
        private readonly quotas: SalesQuotaService,
        private readonly deliveries: SalesDeliveriesService,
    ) {}

    async list(query: ListSalesApprovalsQueryDto, actor: SalesActor) {
        const page = Math.max(query.page ?? 1, 1)
        const limit = Math.min(Math.max(query.limit ?? 20, 1), 100)
        // Hàng đợi duyệt mặc định chỉ hiện việc còn phải làm; nhưng khi hỏi theo một
        // chứng từ cụ thể thì màn hình chi tiết cần cả lịch sử, kể cả vòng duyệt cũ.
        const askingForOneEntity = Boolean(query.salesOrderId || query.withdrawalRequestId)
        const status =
            (query.status as SalesApprovalStatus) ??
            (askingForOneEntity ? undefined : SalesApprovalStatus.PENDING)

        const permissions = new Set(actor.permissions ?? [])
        const isAdmin = permissions.has('system.rbac.admin')
        const decidableTypes = (Object.keys(APPROVAL_TYPE_PERMISSIONS) as SalesApprovalType[]).filter(
            (type) => isAdmin || permissions.has(APPROVAL_TYPE_PERMISSIONS[type]),
        )

        // Bộ lọc chứng từ phải bắt cả hai nhánh: yêu cầu gắn đơn bán, và yêu cầu gắn
        // phiếu rút lô. Mỗi điều kiện là một OR riêng nên chúng cộng dồn (AND) với nhau.
        const documentFilters: Prisma.SalesApprovalRequestWhereInput[] = []
        if (query.customerPartyId) {
            documentFilters.push({
                OR: [
                    { salesOrder: { customerPartyId: query.customerPartyId } },
                    { withdrawalRequest: { customerPartyId: query.customerPartyId } },
                ],
            })
        }
        if (query.kind) {
            // Loại đơn chỉ có ở đơn bán; phiếu rút luôn thuộc đơn LOT.
            documentFilters.push({ salesOrder: { kind: query.kind as SalesOrderKind } })
        }
        const dateRange = buildDateRange(query.dateFrom, query.dateTo)
        if (dateRange) {
            documentFilters.push({
                OR: [
                    { salesOrder: { orderDate: dateRange } },
                    { withdrawalRequest: { requestDate: dateRange } },
                ],
            })
        }
        const keyword = query.keyword?.trim()
        if (keyword) {
            const contains = { contains: keyword, mode: Prisma.QueryMode.insensitive } as const
            documentFilters.push({
                OR: [
                    { salesOrder: { orderNo: contains } },
                    { salesOrder: { customer: { name: contains } } },
                    { salesOrder: { customer: { code: contains } } },
                    { withdrawalRequest: { requestNo: contains } },
                    { withdrawalRequest: { customer: { name: contains } } },
                    { withdrawalRequest: { customer: { code: contains } } },
                ],
            })
        }

        const where: Prisma.SalesApprovalRequestWhereInput = {
            status,
            salesOrderId: query.salesOrderId ?? undefined,
            withdrawalRequestId: query.withdrawalRequestId ?? undefined,
            type: query.type
                ? (query.type as SalesApprovalType)
                : query.mine
                  ? { in: decidableTypes }
                  : undefined,
            ...(documentFilters.length ? { AND: documentFilters } : {}),
        }
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.salesApprovalRequest.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
                include: {
                    salesOrder: {
                        select: {
                            id: true,
                            orderNo: true,
                            kind: true,
                            status: true,
                            orderDate: true,
                            approvalCycle: true,
                            createdById: true,
                            submittedById: true,
                            oversellStatus: true,
                            oversellRequestedBy: true,
                            oversellRequestNote: true,
                            oversellDecisionNote: true,
                            quotaOverrideStatus: true,
                            quotaOverrideRequestNote: true,
                            quotaOverrideDecisionNote: true,
                            legalEntity: { select: { partyId: true } },
                            customer: { select: { id: true, code: true, name: true } },
                            lines: {
                                orderBy: { lineNo: 'asc' },
                                select: {
                                    id: true,
                                    lineNo: true,
                                    productId: true,
                                    issueWarehouseId: true,
                                    receivingWarehouseAreaId: true,
                                    supplySource: true,
                                    preferredSupplierPartyId: true,
                                    orderedActualQty: true,
                                    unitPrice: true,
                                    discountBaseAmount: true,
                                    discountAdjustmentAmount: true,
                                    discountAmount: true,
                                    transportFeeUnitPrice: true,
                                    taxRate: true,
                                    // Người duyệt nhập cước theo xe: cần biết dòng nào đi xe nào.
                                    vehiclePlate: true,
                                    driverName: true,
                                    customerOrderRef: true,
                                    product: { select: { code: true, name: true, uom: true } },
                                    issueWarehouse: {
                                        select: {
                                            id: true,
                                            name: true,
                                            legalEntity: { select: { partyId: true } },
                                        },
                                    },
                                    receivingWarehouseArea: {
                                        select: { id: true, name: true },
                                    },
                                    preferredSupplier: { select: { id: true, code: true, name: true } },
                                },
                            },
                            reservations: {
                                where: { status: { in: ['DRAFT', 'ACTIVE', 'PARTIALLY_RELEASED'] } },
                                select: {
                                    lines: {
                                        where: { activeActualQty: { gt: 0 }, inventoryLotId: { not: null } },
                                        select: {
                                            salesOrderLineId: true,
                                            inventoryLotId: true,
                                            activeActualQty: true,
                                            lot: {
                                                select: {
                                                    lotNo: true,
                                                    releaseCode: true,
                                                    supplier: { select: { id: true, code: true, name: true } },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                    // Yêu cầu duyệt của phiếu rút lô không có salesOrder — hàng đợi
                    // vẫn phải hiện được số phiếu và khách để người duyệt biết đang duyệt gì.
                    withdrawalRequest: {
                        select: {
                            id: true,
                            requestNo: true,
                            requestDate: true,
                            status: true,
                            vehiclePlate: true,
                            driverName: true,
                            salesOrder: { select: { id: true, orderNo: true } },
                            customer: { select: { id: true, code: true, name: true } },
                            lines: {
                                orderBy: { lineNo: 'asc' },
                                select: {
                                    id: true,
                                    lineNo: true,
                                    productId: true,
                                    warehouseId: true,
                                    salesOrderLineId: true,
                                    requestedQty: true,
                                    product: { select: { code: true, name: true, uom: true } },
                                    warehouse: {
                                        select: {
                                            id: true,
                                            name: true,
                                            legalEntity: { select: { partyId: true } },
                                        },
                                    },
                                    orderLine: {
                                        select: {
                                            supplySource: true,
                                            preferredSupplierPartyId: true,
                                            unitPrice: true,
                                            discountBaseAmount: true,
                                            discountAdjustmentAmount: true,
                                            discountAmount: true,
                                            transportFeeUnitPrice: true,
                                            taxRate: true,
                                            preferredSupplier: {
                                                select: { id: true, code: true, name: true },
                                            },
                                            reservationLines: {
                                                where: {
                                                    activeActualQty: { gt: 0 },
                                                    inventoryLotId: { not: null },
                                                    reservation: {
                                                        withdrawalRequestId: null,
                                                        status: {
                                                            in: [
                                                                'DRAFT',
                                                                'ACTIVE',
                                                                'PARTIALLY_RELEASED',
                                                            ],
                                                        },
                                                    },
                                                },
                                                select: {
                                                    warehouseId: true,
                                                    inventoryLotId: true,
                                                    activeActualQty: true,
                                                    lot: {
                                                        select: {
                                                            lotNo: true,
                                                            releaseCode: true,
                                                            supplier: {
                                                                select: {
                                                                    id: true,
                                                                    code: true,
                                                                    name: true,
                                                                },
                                                            },
                                                        },
                                                    },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            }),
            this.prisma.salesApprovalRequest.count({ where }),
        ])

        const previewLines = new Map<
            string,
            {
                productId: string
                supplySource: 'TP' | 'NCC'
                orderedActualQty: Prisma.Decimal
                warehouseId?: string
                warehouseAreaId?: string
                ownerPartyId: string
            }
        >()
        for (const row of rows) {
            if (row.salesOrder) {
                if (row.salesOrder.kind === SalesOrderKind.DAY_TRADE) continue
                for (const line of row.salesOrder.lines) {
                    if (!line.issueWarehouse && !line.receivingWarehouseArea) continue
                    previewLines.set(line.id, {
                        productId: line.productId,
                        supplySource: line.supplySource,
                        orderedActualQty: line.orderedActualQty,
                        warehouseId: line.issueWarehouse?.id,
                        warehouseAreaId: line.receivingWarehouseArea?.id,
                        ownerPartyId: row.salesOrder.legalEntity.partyId,
                    })
                }
            }
            if (row.withdrawalRequest) {
                for (const line of row.withdrawalRequest.lines) {
                    previewLines.set(line.id, {
                        productId: line.productId,
                        supplySource:
                            line.orderLine?.supplySource ?? SalesOrderSupplySource.TP,
                        orderedActualQty: line.requestedQty,
                        warehouseId: line.warehouseId,
                        ownerPartyId: line.warehouse.legalEntity.partyId,
                    })
                }
            }
        }
        const supplierPreviewByLine = new Map<
            string,
            Awaited<ReturnType<SalesReservationService['previewSupplierChoices']>> & {
                /** Tồn tự do tại đây đang được ưu tiên bù cho các đơn chờ bù. */
                owedQty?: string
            }
        >()
        if (previewLines.size) {
            await this.prisma.$transaction(async (tx) => {
                for (const [lineId, line] of previewLines) {
                    const preview = await this.reservations.previewSupplierChoices(
                        tx,
                        {
                            warehouseId: line.warehouseId,
                            warehouseAreaId: line.warehouseAreaId,
                            productId: line.productId,
                            ownerPartyId: line.ownerPartyId,
                            supplySource: line.supplySource,
                        },
                        line.orderedActualQty,
                    )
                    // Tồn tự do được ưu tiên bù cho các đơn đang chờ bù (hàng giữ của chúng đã
                    // phân bổ lại cho đơn khác) trước khi tới đơn mới. Không trừ phần này thì
                    // màn duyệt báo đủ hàng mà bấm duyệt lại bị chặn vì thiếu tồn.
                    const owed = await this.holdReallocations.owedQty(tx, line)
                    if (!owed.greaterThan(0)) {
                        supplierPreviewByLine.set(lineId, preview)
                        continue
                    }
                    const freeQty = preview.supplierOptions
                        .filter((option) => option.supplySource === line.supplySource)
                        .reduce((sum, option) => sum.plus(option.availableQty), new Prisma.Decimal(0))
                    const requestedQty = new Prisma.Decimal(line.orderedActualQty)
                    const availableQty = Prisma.Decimal.min(
                        requestedQty,
                        Prisma.Decimal.max(freeQty.minus(owed), 0),
                    )
                    supplierPreviewByLine.set(lineId, {
                        ...preview,
                        availableQty: availableQty.toString(),
                        shortageQty: requestedQty.minus(availableQty).toString(),
                        owedQty: owed.toString(),
                    })
                }
            })
        }
        // Yêu cầu đã duyệt: tính sẵn lý do không trả về chờ duyệt được để màn hình
        // mờ nút ngay, thay vì để người dùng bấm rồi mới nhận lỗi.
        const reopenOrderIds = [
            ...new Set(
                rows
                    .filter((row) => row.status === SalesApprovalStatus.APPROVED && row.salesOrderId)
                    .map((row) => row.salesOrderId!),
            ),
        ]
        const reopenBlockByOrder = new Map<string, string | null>()
        if (reopenOrderIds.length) {
            await this.prisma.$transaction(async (tx) => {
                for (const orderId of reopenOrderIds) {
                    const block = await this.workflow.findReturnToReviewBlock(tx, orderId)
                    reopenBlockByOrder.set(orderId, block?.message ?? null)
                }
            })
        }
        const holdPlansByLine = await this.holdReallocations.plansForLines(this.prisma, [...previewLines.keys()])
        // Hạn mức bán lúc khan hàng: đơn chờ duyệt nào làm vượt hạn mức của mặt hàng nào.
        const quotaExceededByOrder = new Map<string, Awaited<ReturnType<SalesQuotaService['exceededForOrder']>>>()
        for (const row of rows) {
            const order = row.salesOrder
            if (!order || order.status !== SalesOrderStatus.PENDING_REVIEW || quotaExceededByOrder.has(order.id)) continue
            quotaExceededByOrder.set(order.id, await this.quotas.exceededForOrder(this.prisma, order.id))
        }

        return {
            items: rows.map((row) => ({
                ...row,
                typeLabel: APPROVAL_TYPE_LABELS[row.type],
                canDecide: decidableTypes.includes(row.type),
                returnToPendingBlockedReason:
                    row.status === SalesApprovalStatus.APPROVED && row.salesOrderId
                        ? (reopenBlockByOrder.get(row.salesOrderId) ?? null)
                        : null,
                salesOrder: row.salesOrder
                    ? {
                          ...row.salesOrder,
                          // CK gốc và CK điều chỉnh đã được chốt trên dòng đơn lúc tạo —
                          // đọc thẳng, không tra lại bảng công bố (bảng có thể đã đổi).
                           lines: row.salesOrder.lines.map((line) => ({
                               ...line,
                               supplierAllocations: row.salesOrder!.reservations
                                   .flatMap((reservation) => reservation.lines)
                                   .filter((allocation) => allocation.salesOrderLineId === line.id)
                                   .map((allocation) => ({
                                       inventoryLotId: allocation.inventoryLotId,
                                       lotNo: allocation.lot?.lotNo ?? null,
                                       supplier: allocation.lot?.supplier ?? null,
                                       releaseCode: allocation.lot?.releaseCode ?? null,
                                       actualQty: allocation.activeActualQty.toString(),
                                    })),
                                supplierPreview: supplierPreviewByLine.get(line.id) ?? null,
                                // Nguồn hàng đang giữ của đơn khác mà người duyệt đã chọn cho dòng này.
                                holdPlans: holdPlansByLine.get(line.id) ?? [],
                                quotaExceeded:
                                    quotaExceededByOrder
                                        .get(row.salesOrder!.id)
                                        ?.find((item) => item.productId === line.productId) ?? null,
                                lineNetAmount: salesLineNetAmount(line).toString(),
                          })),
                          orderNetAmount: row.salesOrder.lines
                              .reduce(
                                  (sum, line) =>
                                      sum.plus(
                                          salesLineNetAmount(line),
                                      ),
                                  new Prisma.Decimal(0),
                              )
                              .toString(),
                      }
                    : row.salesOrder,
                withdrawalRequest: row.withdrawalRequest
                    ? {
                          ...row.withdrawalRequest,
                          lines: row.withdrawalRequest.lines.map((line) => {
                              const source = line.orderLine
                              const unitPrice = source?.unitPrice ?? new Prisma.Decimal(0)
                              const discountAmount =
                                  source?.discountAmount ?? new Prisma.Decimal(0)
                              const transportFeeUnitPrice =
                                  source?.transportFeeUnitPrice ?? new Prisma.Decimal(0)
                              return {
                                  id: line.id,
                                  lineNo: line.lineNo,
                                  productId: line.productId,
                                  issueWarehouseId: line.warehouseId,
                                  receivingWarehouseAreaId: null,
                                  supplySource:
                                      source?.supplySource ?? SalesOrderSupplySource.TP,
                                  preferredSupplierPartyId:
                                      source?.preferredSupplierPartyId ?? null,
                                  orderedActualQty: line.requestedQty.toString(),
                                  unitPrice: unitPrice.toString(),
                                  discountBaseAmount:
                                      source?.discountBaseAmount?.toString() ?? '0',
                                  discountAdjustmentAmount:
                                      source?.discountAdjustmentAmount?.toString() ?? '0',
                                  discountAmount: discountAmount.toString(),
                                  transportFeeUnitPrice: transportFeeUnitPrice.toString(),
                                  taxRate: source?.taxRate?.toString() ?? null,
                                  product: line.product,
                                  issueWarehouse: {
                                      id: line.warehouse.id,
                                      name: line.warehouse.name,
                                  },
                                  receivingWarehouseArea: null,
                                  preferredSupplier: source?.preferredSupplier ?? null,
                                  supplierAllocations: (source?.reservationLines ?? [])
                                      .filter(
                                          (allocation) =>
                                              allocation.warehouseId === line.warehouseId,
                                      )
                                      .map((allocation) => ({
                                          inventoryLotId: allocation.inventoryLotId,
                                          lotNo: allocation.lot?.lotNo ?? null,
                                          supplier: allocation.lot?.supplier ?? null,
                                          releaseCode: allocation.lot?.releaseCode ?? null,
                                          actualQty: allocation.activeActualQty.toString(),
                                      })),
                                  supplierPreview: supplierPreviewByLine.get(line.id) ?? null,
                                  lineNetAmount: new Prisma.Decimal(line.requestedQty)
                                      .mul(salesLineNetUnitPrice({ unitPrice, discountAmount, transportFeeUnitPrice }))
                                      .toString(),
                              }
                          }),
                          requestNetAmount: row.withdrawalRequest.lines
                              .reduce((sum, line) => {
                                  const unitPrice =
                                      line.orderLine?.unitPrice ?? new Prisma.Decimal(0)
                                  const discountAmount =
                                      line.orderLine?.discountAmount ?? new Prisma.Decimal(0)
                                  const transportFeeUnitPrice =
                                      line.orderLine?.transportFeeUnitPrice ?? new Prisma.Decimal(0)
                                  return sum.plus(
                                      new Prisma.Decimal(line.requestedQty).mul(
                                          salesLineNetUnitPrice({ unitPrice, discountAmount, transportFeeUnitPrice }),
                                      ),
                                  )
                              }, new Prisma.Decimal(0))
                              .toString(),
                      }
                    : row.withdrawalRequest,
            })),
            total,
            page,
            limit,
        }
    }

    /**
     * Người duyệt sửa CK điều chỉnh ngay trên hàng đợi. CK cuối luôn = CK gốc + điều
     * chỉnh, nên thành tiền của đơn tính lại theo con số mới.
     *
     * CK gốc giữ nguyên: đó là mức đã công bố, không phải thứ người duyệt được viết đè.
     * Chỉ sửa được khi đơn còn đang chờ duyệt — đơn đã chốt thì phải thu hồi mới sửa.
     */
    async adjustLineDiscount(
        lineId: string,
        discountAdjustmentAmount: number,
        actor: SalesActor,
    ) {
        return this.prisma.$transaction(async (tx) => {
            const line = await tx.salesOrderLine.findUnique({
                where: { id: lineId },
                select: {
                    id: true,
                    discountBaseAmount: true,
                    unitPrice: true,
                    salesOrder: { select: { id: true, orderNo: true, status: true } },
                },
            })
            if (!line) throw new NotFoundException('SALES_ORDER_LINE_NOT_FOUND')
            if (line.salesOrder.status !== SalesOrderStatus.PENDING_REVIEW) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_PENDING_REVIEW',
                    message: `Đơn ${line.salesOrder.orderNo} không còn ở trạng thái chờ duyệt nên không sửa được chiết khấu.`,
                })
            }

            const adjustment = new Prisma.Decimal(discountAdjustmentAmount)
            const finalDiscount = new Prisma.Decimal(line.discountBaseAmount).plus(adjustment)
            if (finalDiscount.isNegative()) {
                throw new BadRequestException({
                    code: 'DISCOUNT_NEGATIVE',
                    message: 'Chiết khấu cuối không được âm — điều chỉnh giảm quá mức chiết khấu gốc.',
                })
            }
            if (finalDiscount.greaterThan(line.unitPrice)) {
                throw new BadRequestException({
                    code: 'DISCOUNT_EXCEEDS_PRICE',
                    message: 'Chiết khấu cuối vượt quá đơn giá — thành tiền sẽ âm.',
                })
            }

            await tx.salesOrderLine.update({
                where: { id: lineId },
                data: {
                    discountAdjustmentAmount: adjustment,
                    discountAmount: finalDiscount,
                },
            })

            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: line.salesOrder.id,
                eventType: 'ADJUST_DISCOUNT',
                actorId: actor.userId,
                metadata: {
                    salesOrderLineId: lineId,
                    discountAdjustmentAmount: adjustment.toString(),
                    discountAmount: finalDiscount.toString(),
                },
            })

            const lines = await tx.salesOrderLine.findMany({
                where: { salesOrderId: line.salesOrder.id },
                select: { orderedActualQty: true, unitPrice: true, discountAmount: true, transportFeeUnitPrice: true },
            })
            const orderNetAmount = lines.reduce(
                (sum, row) =>
                    sum.plus(salesLineNetAmount(row)),
                new Prisma.Decimal(0),
            )

            return {
                salesOrderLineId: lineId,
                salesOrderId: line.salesOrder.id,
                discountBaseAmount: line.discountBaseAmount.toString(),
                discountAdjustmentAmount: adjustment.toString(),
                discountAmount: finalDiscount.toString(),
                orderNetAmount: orderNetAmount.toString(),
            }
        })
    }

    /** Chọn một mã NCC cụ thể hoặc trả về AUTO FIFO khi đơn còn ở hàng đợi duyệt. */
    /** Sửa CPVC trong lúc chờ duyệt; cờ đầu đơn được đồng bộ theo các dòng có cước. */
    async adjustLineTransportFee(lineId: string, transportFeeUnitPrice: number, actor: SalesActor) {
        // Đơn có cước là một đơn riêng: thêm cước cho một xe của đơn nhiều xe thì xe đó tách ra.
        const split = await this.workflow.splitPendingVehicleForTransport(lineId, transportFeeUnitPrice, actor)
        if (split) {
            return {
                salesOrderLineId: lineId,
                salesOrderId: split.newOrderId,
                transportFeeUnitPrice: String(transportFeeUnitPrice),
                split,
            }
        }
        return this.prisma.$transaction(async (tx) => {
            const line = await tx.salesOrderLine.findUnique({
                where: { id: lineId },
                select: {
                    id: true, vehiclePlate: true, driverName: true,
                    salesOrder: {
                        select: {
                            id: true, orderNo: true, status: true, kind: true,
                            transportVehiclePlate: true, transportDriverName: true,
                            customer: { select: { name: true } },
                        },
                    },
                },
            })
            if (!line) throw new NotFoundException('SALES_ORDER_LINE_NOT_FOUND')
            if (line.salesOrder.kind === SalesOrderKind.LOT) throw new BadRequestException('TRANSPORT_FEE_NOT_SUPPORTED_FOR_LOT')
            if (line.salesOrder.status !== SalesOrderStatus.PENDING_REVIEW) throw new BadRequestException('SALES_ORDER_NOT_PENDING_REVIEW')

            const fee = new Prisma.Decimal(transportFeeUnitPrice)
            await tx.salesOrderLine.update({ where: { id: lineId }, data: { transportFeeUnitPrice: fee, isTransportFeeApplicable: fee.greaterThan(0) } })
            const feeLines = await tx.salesOrderLine.count({ where: { salesOrderId: line.salesOrder.id, transportFeeUnitPrice: { gt: 0 } } })
            const hasTransportFee = feeLines > 0
            const vehiclePlate = line.salesOrder.transportVehiclePlate ?? line.vehiclePlate
            const driverName = line.salesOrder.transportDriverName ?? line.driverName
            if (hasTransportFee && (!vehiclePlate || !driverName)) throw new BadRequestException('TRANSPORT_VEHICLE_DRIVER_REQUIRED')
            await tx.salesOrder.update({
                where: { id: line.salesOrder.id },
                data: { hasTransportFee, transportVehiclePlate: hasTransportFee ? vehiclePlate : null, transportDriverName: hasTransportFee ? driverName : null },
            })
            const currentRequest = await tx.salesOrderTransportRequest.findUnique({
                where: { salesOrderId: line.salesOrder.id },
                select: { id: true, status: true },
            })
            if (hasTransportFee) {
                const request = await tx.salesOrderTransportRequest.upsert({
                    where: { salesOrderId: line.salesOrder.id },
                    create: {
                        salesOrderId: line.salesOrder.id,
                        tripNo: `CX-${line.salesOrder.orderNo}`,
                        plannedVehiclePlate: vehiclePlate,
                        plannedDriverName: driverName,
                    },
                    update: {
                        plannedVehiclePlate: vehiclePlate,
                        plannedDriverName: driverName,
                        ...(currentRequest?.status === 'CANCELLED' ? { status: 'NEW', acknowledgedAt: null } : {}),
                    },
                    select: { id: true },
                })
                // Nếu CPVC được thêm trong lúc duyệt, đơn đã qua bước submit nên phải tạo thông báo tại đây.
                if (!currentRequest || currentRequest.status === 'CANCELLED') {
                    await this.notificationOutbox.emit({
                        eventType: SALES_NOTIFICATION_EVENTS.TRANSPORT_REQUESTED,
                        aggregateType: 'SALES_TRANSPORT_REQUEST',
                        aggregateId: request.id,
                        dedupeKey: `${SALES_NOTIFICATION_EVENTS.TRANSPORT_REQUESTED}:${line.salesOrder.id}:${request.id}:${Date.now()}`,
                        payload: {
                            entityType: 'SALES_TRANSPORT_REQUEST', entityId: request.id,
                            workItemSourceType: 'SALES_TRANSPORT_REQUEST', workItemSourceId: request.id,
                            actionRequired: true, orderNo: line.salesOrder.orderNo,
                            customerName: line.salesOrder.customer.name, vehiclePlate, driverName,
                            recipientPermissionCodes: [PERMISSIONS.operations.roadManage],
                        },
                    }, tx)
                }
            } else {
                const cancelled = await tx.salesOrderTransportRequest.findUnique({ where: { salesOrderId: line.salesOrder.id }, select: { id: true } })
                await tx.salesOrderTransportRequest.updateMany({ where: { salesOrderId: line.salesOrder.id }, data: { status: 'CANCELLED' } })
                // Bỏ cước vận chuyển khi đang duyệt: việc của đội xe không còn nữa.
                if (cancelled) {
                    await this.notificationOutbox.resolveWorkItems(
                        [transportTaskTarget(cancelled.id)],
                        tx,
                    )
                }
            }
            await this.events.record(tx, { entityType: 'SALES_ORDER', entityId: line.salesOrder.id, eventType: 'ADJUST_TRANSPORT_FEE', actorId: actor.userId, metadata: { salesOrderLineId: lineId, transportFeeUnitPrice: fee.toString() } })
            const lines = await tx.salesOrderLine.findMany({ where: { salesOrderId: line.salesOrder.id }, select: { orderedActualQty: true, unitPrice: true, discountAmount: true, transportFeeUnitPrice: true } })
            const orderNetAmount = lines.reduce((sum, row) => sum.plus(salesLineNetAmount(row)), new Prisma.Decimal(0))
            return { salesOrderLineId: lineId, salesOrderId: line.salesOrder.id, transportFeeUnitPrice: fee.toString(), orderNetAmount: orderNetAmount.toString() }
        })
    }

    async adjustLineSupplier(
        lineId: string,
        supplierPartyId: string | null | undefined,
        supplySource: SalesOrderSupplySource | undefined,
        actor: SalesActor,
    ) {
        return this.prisma.$transaction(async (tx) => {
            const line = await tx.salesOrderLine.findUnique({
                where: { id: lineId },
                include: {
                    salesOrder: {
                        select: {
                            id: true,
                            orderNo: true,
                            kind: true,
                            status: true,
                            legalEntity: { select: { partyId: true } },
                        },
                    },
                    issueWarehouse: {
                        select: { id: true, legalEntity: { select: { partyId: true } } },
                    },
                    receivingWarehouseArea: { select: { id: true } },
                },
            })
            if (!line) throw new NotFoundException('SALES_ORDER_LINE_NOT_FOUND')
            if (
                (line.salesOrder.kind !== SalesOrderKind.SINGLE &&
                    line.salesOrder.kind !== SalesOrderKind.LOT) ||
                line.salesOrder.status !== SalesOrderStatus.PENDING_REVIEW
            ) {
                throw new BadRequestException({
                    code: 'SALES_ORDER_NOT_PENDING_REVIEW',
                    message: `Đơn ${line.salesOrder.orderNo} không còn ở trạng thái chờ duyệt nên không đổi được Mã NCC.`,
                })
            }
            if (!line.issueWarehouse && !line.receivingWarehouseArea) {
                throw new BadRequestException({ code: 'RECEIVING_WAREHOUSE_REQUIRED', message: 'Dòng đơn chưa có Kho nhận.' })
            }

            const selectedSupplierId = supplierPartyId || null
            const selectedSupplySource = supplySource ?? line.supplySource
            if (selectedSupplierId) {
                const preview = await this.reservations.previewSupplierChoices(
                    tx,
                    {
                        warehouseId: line.issueWarehouse?.id,
                        warehouseAreaId: line.receivingWarehouseArea?.id,
                        productId: line.productId,
                        ownerPartyId: line.salesOrder.legalEntity.partyId,
                        supplySource: selectedSupplySource,
                    },
                    line.orderedActualQty,
                )
                const option = preview.supplierOptions.find(
                    (row) =>
                        row.supplierPartyId === selectedSupplierId &&
                        row.supplySource === selectedSupplySource,
                )
                if (!option) {
                    throw new BadRequestException({
                        code: 'SUPPLIER_STOCK_NOT_AVAILABLE',
                        message: 'Mã NCC đã chọn không có tồn phù hợp tại Kho nhận của dòng đơn.',
                    })
                }
                if (new Prisma.Decimal(option.availableQty).lessThan(line.orderedActualQty)) {
                    throw new BadRequestException({
                        code: 'SUPPLIER_STOCK_INSUFFICIENT',
                        message: `Mã NCC ${option.supplierCode} chỉ còn ${option.availableQty}, không đủ ${line.orderedActualQty}.`,
                    })
                }
            }

            const updated = await tx.salesOrderLine.update({
                where: { id: line.id },
                data: {
                    preferredSupplierPartyId: selectedSupplierId,
                    ...(selectedSupplierId ? { supplySource: selectedSupplySource } : {}),
                },
                select: {
                    id: true,
                    supplySource: true,
                    preferredSupplierPartyId: true,
                    preferredSupplier: { select: { id: true, code: true, name: true } },
                },
            })
            await this.events.record(tx, {
                entityType: 'SALES_ORDER',
                entityId: line.salesOrder.id,
                eventType: 'SELECT_FIFO_SUPPLIER',
                actorId: actor.userId,
                metadata: {
                    salesOrderLineId: line.id,
                    supplierPartyId: selectedSupplierId,
                    supplySource: selectedSupplierId ? selectedSupplySource : line.supplySource,
                    mode: selectedSupplierId ? 'MANUAL' : 'FIFO',
                },
            })
            return updated
        })
    }

    private assertActorCanDecide(type: SalesApprovalType, actor: SalesActor) {
        const permissions = new Set(actor.permissions ?? [])
        if (permissions.has('system.rbac.admin')) return
        if (!permissions.has(APPROVAL_TYPE_PERMISSIONS[type])) {
            throw new ForbiddenException({
                code: 'SALES_APPROVAL_PERMISSION_MISSING',
                message: `Bạn không có quyền duyệt ${APPROVAL_TYPE_LABELS[type]}.`,
            })
        }
    }

    /** Reopen an approved order in the same approval cycle for a new decision. */
    async returnToPending(requestId: string, actor: SalesActor) {
        const salesOrderId = await this.prisma.$transaction(async (tx) => {
            const request = await tx.salesApprovalRequest.findUnique({
                where: { id: requestId },
                select: { id: true, type: true, status: true, salesOrderId: true },
            })
            if (!request) throw new NotFoundException('SALES_APPROVAL_NOT_FOUND')
            if (!request.salesOrderId) {
                throw new BadRequestException({
                    code: 'SALES_APPROVAL_REOPEN_ORDER_ONLY',
                    message: 'Chỉ có thể trả đơn bán về chờ duyệt tại màn này.',
                })
            }
            if (request.status !== SalesApprovalStatus.APPROVED) {
                throw new BadRequestException({
                    code: 'SALES_APPROVAL_NOT_APPROVED',
                    message: 'Chỉ yêu cầu đã duyệt mới có thể trả về chờ duyệt.',
                })
            }
            this.assertActorCanDecide(request.type, actor)
            await this.workflow.returnApprovedOrderToReview(tx, request.salesOrderId, actor)
            return request.salesOrderId
        })
        return { salesOrderId, status: SalesOrderStatus.PENDING_REVIEW }
    }

    /**
     * Phiếu rút lô đi cùng hàng đợi duyệt với đơn bán, nhưng vòng đời riêng: duyệt xong
     * mới giữ tồn và đẩy việc sang kho, từ chối thì trả phiếu về cho Sale sửa.
     *
     * Một phiếu chỉ sinh đúng một yêu cầu STANDARD mỗi vòng nên không phải đếm yêu cầu
     * còn treo như bên đơn bán.
     */
    private async decideWithdrawal(
        tx: Prisma.TransactionClient,
        requestId: string,
        request: { withdrawalRequestId: string | null; approvalCycle: number; type: SalesApprovalType },
        decision: 'APPROVED' | 'REJECTED',
        note: string | undefined,
        actor: SalesActor,
    ) {
        const withdrawalId = request.withdrawalRequestId!
        const withdrawal = await tx.salesLotWithdrawalRequest.findUnique({
            where: { id: withdrawalId },
            select: {
                id: true,
                status: true,
                approvalCycle: true,
                createdById: true,
                submittedById: true,
                salesOrder: { select: { orderNo: true, status: true } },
            },
        })
        if (!withdrawal) throw new NotFoundException('SALES_WITHDRAWAL_NOT_FOUND')
        // Duyệt = giữ hàng từ lô nguồn. Lô đã hủy/hoàn tất thì báo thẳng, thay vì để bước
        // giữ hàng hỏng với câu "lượng đã giữ không còn đủ" khó hiểu. Từ chối thì vẫn cho.
        if (
            decision === 'APPROVED' &&
            withdrawal.salesOrder &&
            withdrawal.salesOrder.status !== SalesOrderStatus.CONFIRMED
        ) {
            throw new BadRequestException({
                code: 'WITHDRAWAL_SOURCE_NOT_ACTIVE_LOT',
                message: `Đơn lô nguồn ${withdrawal.salesOrder.orderNo} không còn hoạt động (${withdrawal.salesOrder.status}) — từ chối phiếu để Sale chọn lô khác.`,
            })
        }
        if (
            withdrawal.status !== SalesWithdrawalStatus.PENDING_REVIEW ||
            request.approvalCycle !== withdrawal.approvalCycle
        ) {
            throw new BadRequestException({
                code: 'SALES_APPROVAL_NOT_PENDING',
                message: 'Yêu cầu duyệt không còn hiệu lực (đã xử lý hoặc phiếu đã thay đổi).',
            })
        }
        const isSystemAdmin = new Set(actor.permissions ?? []).has('system.rbac.admin')
        if (
            process.env.SALES_MAKER_CHECKER !== '0' &&
            !isSystemAdmin &&
            actor.userId &&
            (actor.userId === withdrawal.createdById || actor.userId === withdrawal.submittedById)
        ) {
            throw new ForbiddenException({
                code: 'SALES_APPROVAL_MAKER_CHECKER',
                message: 'Người tạo/gửi phiếu không được tự duyệt phiếu của mình.',
            })
        }

        await tx.salesApprovalRequest.update({
            where: { id: requestId },
            data: {
                status:
                    decision === 'APPROVED'
                        ? SalesApprovalStatus.APPROVED
                        : SalesApprovalStatus.REJECTED,
                decidedById: actor.userId,
                decidedAt: new Date(),
                decisionNote: note?.trim() || null,
            },
        })
        await this.events.record(tx, {
            entityType: 'SALES_APPROVAL',
            entityId: requestId,
            eventType: decision,
            fromStatus: SalesApprovalStatus.PENDING,
            toStatus: decision,
            actorId: actor.userId,
            reason: note?.trim() || null,
            cycle: request.approvalCycle,
            metadata: { withdrawalRequestId: withdrawalId, type: request.type },
        })

        if (decision === 'REJECTED') {
            await this.withdrawals.onRejected(tx, withdrawalId, actor, note!.trim())
            return
        }
        await this.withdrawals.onApproved(tx, withdrawalId, actor)
    }

    async decide(
        requestId: string,
        decision: 'APPROVED' | 'REJECTED',
        note: string | undefined,
        actor: SalesActor,
    ) {
        if (decision === 'REJECTED' && !note?.trim()) {
            throw new BadRequestException({
                code: 'DECISION_NOTE_REQUIRED',
                message: 'Từ chối bắt buộc phải nhập lý do.',
            })
        }

        const salesOrderId = await this.prisma.$transaction(async (tx) => {
            const request = await tx.salesApprovalRequest.findUnique({
                where: { id: requestId },
                include: {
                    salesOrder: {
                        include: { customer: { select: { name: true } } },
                    },
                },
            })
            if (!request) throw new NotFoundException('SALES_APPROVAL_NOT_FOUND')
            this.assertActorCanDecide(request.type, actor)

            const order = request.salesOrder
            if (!order) {
                if (!request.withdrawalRequestId) {
                    throw new BadRequestException({
                        code: 'SALES_APPROVAL_NO_TARGET',
                        message: 'Yêu cầu duyệt không gắn với chứng từ nào.',
                    })
                }
                await this.decideWithdrawal(tx, requestId, request, decision, note, actor)
                return null
            }
            if (
                request.status !== SalesApprovalStatus.PENDING ||
                order.status !== SalesOrderStatus.PENDING_REVIEW ||
                request.approvalCycle !== order.approvalCycle
            ) {
                throw new BadRequestException({
                    code: 'SALES_APPROVAL_NOT_PENDING',
                    message: 'Yêu cầu duyệt không còn hiệu lực (đã xử lý hoặc đơn đã thay đổi).',
                })
            }
            // Maker-checker (D5): system admin has full authority and may decide
            // their own order; every other user remains subject to maker-checker.
            const isSystemAdmin = new Set(actor.permissions ?? []).has('system.rbac.admin')
            if (
                process.env.SALES_MAKER_CHECKER !== '0' &&
                !isSystemAdmin &&
                actor.userId &&
                (actor.userId === order.createdById || actor.userId === order.submittedById)
            ) {
                throw new ForbiddenException({
                    code: 'SALES_APPROVAL_MAKER_CHECKER',
                    message: 'Người tạo/gửi đơn không được tự duyệt đơn của mình.',
                })
            }

            const now = new Date()
            await tx.salesApprovalRequest.update({
                where: { id: requestId },
                data: {
                    status:
                        decision === 'APPROVED'
                            ? SalesApprovalStatus.APPROVED
                            : SalesApprovalStatus.REJECTED,
                    decidedById: actor.userId,
                    decidedAt: now,
                    decisionNote: note?.trim() || null,
                },
            })
            await this.events.record(tx, {
                entityType: 'SALES_APPROVAL',
                entityId: requestId,
                eventType: decision,
                fromStatus: SalesApprovalStatus.PENDING,
                toStatus: decision,
                actorId: actor.userId,
                reason: note?.trim() || null,
                cycle: request.approvalCycle,
                metadata: { salesOrderId: order.id, type: request.type },
            })
            if (decision === 'APPROVED') {
                // Loại duyệt này đã có người ký: rút việc khỏi hàng chờ của những người cùng quyền.
                await this.notificationOutbox.resolveWorkItems(
                    salesApprovalTaskTargets(order.id, [request.type], request.approvalCycle),
                    tx,
                )
            }

            if (decision === 'REJECTED') {
                // One rejection rejects the order; sibling pending requests become moot.
                await tx.salesApprovalRequest.updateMany({
                    where: {
                        salesOrderId: order.id,
                        approvalCycle: order.approvalCycle,
                        status: SalesApprovalStatus.PENDING,
                    },
                    data: { status: SalesApprovalStatus.CANCELLED },
                })
                await tx.salesOrder.update({
                    where: { id: order.id },
                    data: {
                        status: SalesOrderStatus.REJECTED,
                        rejectedReason: note!.trim(),
                        version: { increment: 1 },
                    },
                })
                await this.events.record(tx, {
                    entityType: 'SALES_ORDER',
                    entityId: order.id,
                    eventType: 'REJECT',
                    fromStatus: SalesOrderStatus.PENDING_REVIEW,
                    toStatus: SalesOrderStatus.REJECTED,
                    actorId: actor.userId,
                    reason: note!.trim(),
                    cycle: order.approvalCycle,
                })
                const decider = actor.userId
                    ? await tx.user.findUnique({
                          where: { id: actor.userId },
                          select: { name: true, username: true },
                      })
                    : null
                await this.notificationOutbox.emit(
                    {
                        eventType: SALES_NOTIFICATION_EVENTS.ORDER_REJECTED,
                        aggregateType: 'SALES_ORDER',
                        aggregateId: order.id,
                        dedupeKey: `${SALES_NOTIFICATION_EVENTS.ORDER_REJECTED}:${order.id}:cycle${order.approvalCycle}`,
                        payload: {
                            entityType: 'SALES_ORDER',
                            entityId: order.id,
                            workItemSourceType: 'SALES_ORDER',
                            workItemSourceId: order.id,
                            actionRequired: true,
                            orderNo: order.orderNo,
                            customerName: order.customer.name,
                            approvalType: request.type,
                            approvalTypeLabel: APPROVAL_TYPE_LABELS[request.type],
                            deciderName: decider?.name ?? decider?.username ?? 'Người duyệt',
                            decisionNote: note!.trim(),
                            cycle: order.approvalCycle,
                            // Một loại từ chối là cả đơn bị từ chối: mọi việc chờ duyệt của vòng này đóng lại.
                            resolveWorkItems: salesApprovalTaskTargets(order.id, undefined, order.approvalCycle),
                            recipientUserIds: [order.createdById, order.submittedById].filter(
                                (value): value is string => !!value,
                            ),
                            excludeUserIds: actor.userId ? [actor.userId] : [],
                        },
                    },
                    tx,
                )
                return order.id
            }

            const stillPending = await tx.salesApprovalRequest.count({
                where: {
                    salesOrderId: order.id,
                    approvalCycle: order.approvalCycle,
                    status: SalesApprovalStatus.PENDING,
                },
            })
            if (stillPending === 0) {
                await tx.salesOrder.update({
                    where: { id: order.id },
                    data: {
                        status: SalesOrderStatus.CONFIRMED,
                        approvedAt: now,
                        approvedById: actor.userId,
                        version: { increment: 1 },
                    },
                })
                await this.events.record(tx, {
                    entityType: 'SALES_ORDER',
                    entityId: order.id,
                    eventType: 'APPROVE',
                    fromStatus: SalesOrderStatus.PENDING_REVIEW,
                    toStatus: SalesOrderStatus.CONFIRMED,
                    actorId: actor.userId,
                    cycle: order.approvalCycle,
                })
                await this.workflow.emitOrderApproved(tx, {
                    orderId: order.id,
                    orderNo: order.orderNo,
                    customerName: order.customer.name,
                    recipientUserIds: [order.createdById, order.submittedById].filter(
                        (value): value is string => !!value,
                    ),
                    cycle: order.approvalCycle,
                })
                // Approval itself changes no stock; it opens lot balances or triggers the
                // hold and the per-warehouse issue jobs (spec v1.2 §4.1, §4.2).
                await this.workflow.onApproved(tx, order.id, actor)
            }
            return order.id
        })

        return this.prisma.salesApprovalRequest.findUnique({
            where: { id: requestId },
            include: {
                salesOrder: {
                    select: { id: true, orderNo: true, status: true, approvalCycle: true },
                },
            },
        }).then((row) => ({ ...row, salesOrderId }))
    }

    /**
     * Duyệt/từ chối nhiều yêu cầu một lượt.
     *
     * Chạy tuần tự và bắt lỗi từng cái thay vì gói vào một transaction: mỗi yêu cầu là
     * một quyết định độc lập, một cái hỏng (đơn đã đổi, hết quyền) không có lý do gì làm
     * hỏng những cái còn lại. Kết quả trả về nói rõ cái nào không xong và vì sao.
     */
    async decideMany(
        requestIds: string[],
        decision: 'APPROVED' | 'REJECTED',
        note: string | undefined,
        actor: SalesActor,
        options: { issue?: boolean } = {},
    ) {
        const issue = options.issue === true && decision === 'APPROVED'
        if (issue && !(actor.permissions ?? []).includes(PERMISSIONS.sales.deliveryConfirm)) {
            throw new ForbiddenException({
                code: 'SALES_APPROVAL_ISSUE_FORBIDDEN',
                message: 'Bạn không có quyền xác nhận xuất kho.',
            })
        }
        const succeeded: string[] = []
        const failed: Array<{ id: string; orderNo: string | null; message: string }> = []
        const approvedOrderIds = new Set<string>()

        for (const id of requestIds) {
            try {
                const result = await this.decide(id, decision, note, actor)
                succeeded.push(id)
                if (result?.salesOrderId) approvedOrderIds.add(result.salesOrderId)
            } catch (error) {
                const request = await this.prisma.salesApprovalRequest.findUnique({
                    where: { id },
                    select: { salesOrder: { select: { orderNo: true } } },
                })
                const raw = (error as { response?: { message?: string }; message?: string })
                failed.push({
                    id,
                    orderNo: request?.salesOrder?.orderNo ?? null,
                    message: raw?.response?.message ?? raw?.message ?? 'Không xử lý được',
                })
            }
        }
        if (!issue) return { succeeded: succeeded.length, failed }
        return { succeeded: succeeded.length, failed, issue: await this.issueApproved(approvedOrderIds, actor) }
    }

    /**
     * Xuất kho ngay các lệnh xuất mà việc duyệt vừa sinh ra. Đơn còn chờ yêu cầu duyệt khác,
     * đơn lô (khách rút sau) hay đơn thiếu lô thì không có lệnh READY — báo lại để kho làm tay.
     */
    private async issueApproved(orderIds: Set<string>, actor: SalesActor) {
        const empty = { confirmed: 0, failed: 0, results: [] as Array<Record<string, unknown>>, skippedOrderNos: [] as string[] }
        if (!orderIds.size) return empty
        const orders = await this.prisma.salesOrder.findMany({
            where: { id: { in: [...orderIds] }, status: { not: SalesOrderStatus.PENDING_REVIEW } },
            select: {
                id: true,
                orderNo: true,
                deliveries: { where: { status: SalesDeliveryStatus.READY }, select: { id: true } },
            },
        })
        const deliveryIds = orders.flatMap((order) => order.deliveries.map((row) => row.id))
        const skippedOrderNos = orders
            .filter((order) => !order.deliveries.length)
            .map((order) => order.orderNo ?? order.id)
        if (!deliveryIds.length) return { ...empty, skippedOrderNos }
        const outcome = await this.deliveries.quickConfirm({ ids: deliveryIds }, actor)
        return { ...outcome, skippedOrderNos }
    }
}
