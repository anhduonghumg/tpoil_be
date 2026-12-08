import { PLAN_SUMMARY_INCLUDE } from 'src/modules/purchases/commercial-payments/payment-request-status'
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
    ContractStatus,
    PaymentMode,
    PaymentTermType,
    PartyRoleType,
    PricingStageType,
    Prisma,
    PurchaseBizType,
    PurchaseOrderStatus,
    PurchaseOrderType,
    TermPaymentRequestStatus,
    TermPurchaseFlowType,
    TermTransportMode,
    WarehousePartyRole,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { CreateTermPurchaseOrderDto } from './dto/create-term-purchase-order.dto'
import { ListTermPurchaseOrdersQueryDto } from './dto/list-term-purchase-orders.query.dto'
import { UpdateTermPurchaseOrderDto } from './dto/update-term-purchase-order.dto'
import { PurchaseTermMapper } from './purchase-term.mapper'
import { termListSummary } from './purchase-term-list-summary'
import { pricingMethodOfSupplier } from './pricing/pricing-method'
import { TERM_PURCHASE_FLOW, TERM_PURCHASE_FLOW_CODE } from 'src/modules/workflow/flows/term-purchase.flow'
import { PurchaseTermNextActionService } from './purchase-term-next-action.service'
import { TRADING_CONTRACT_TYPE_WHERE } from 'src/modules/contracts/contract-type.constants'
import dayjs from 'dayjs'
import { findPlattsWindow } from './platts-window'
import { vnDateKey } from 'src/common/utils/date.utils'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { OPERATIONS_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'

@Injectable()
export class PurchaseTermOrdersService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly nextActionService: PurchaseTermNextActionService,
        private readonly notificationOutbox: NotificationOutboxService,
    ) {}

    /**
     * Đơn TERM có thuê tàu: sinh lệnh thuê tàu nháp (nếu chưa có) và giao việc cho vận hành hoàn thiện
     * lệnh — chọn tàu, xác nhận tàu, bảo hiểm, giám định. Việc đóng khi lệnh được xác nhận hoặc hủy.
     */
    private async openCharterForTerm(tx: Prisma.TransactionClient, purchaseOrderId: string) {
        const order = await tx.purchaseOrder.findUniqueOrThrow({
            where: { id: purchaseOrderId },
            include: {
                supplier: { select: { code: true, name: true } },
                lines: { include: { product: { select: { code: true, name: true } } }, orderBy: { lineNo: 'asc' } },
                shipCharterOrders: { where: { status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'asc' }, take: 1 },
            },
        })
        const totalQty = order.lines.reduce((sum, line) => sum + Number(line.orderedQty || 0), 0)
        const charter =
            order.shipCharterOrders[0] ??
            (await tx.shipCharterOrder.create({
                data: {
                    charterOrderNo: `CH-${order.orderNo}`,
                    sourceType: 'FROM_TERM',
                    purchaseOrderId: order.id,
                    cargoName: order.lines.map((line) => line.product.name).join(', '),
                    plannedQty: new Prisma.Decimal(totalQty),
                    dischargePort: order.deliveryLocation,
                    laycanTo: order.expectedDate,
                    // Hàng TERM đi tàu luôn mua bảo hiểm hàng hóa theo chuyến.
                    insuranceRequired: true,
                    status: 'DRAFT',
                    note: `Tự động sinh từ đơn TERM ${order.orderNo}`,
                },
            }))
        if (charter.status !== 'DRAFT' && charter.status !== 'WAITING_CONFIRMATION') return

        const products = [...new Set(order.lines.map((line) => line.product.code || line.product.name))].join(', ')
        const detailText = [
            order.supplier?.code || order.supplier?.name,
            products,
            totalQty ? `${Math.round(totalQty).toLocaleString('vi-VN')} lít` : '',
            order.expectedDate ? `dự kiến ${dayjs(order.expectedDate).format('DD/MM/YYYY')}` : '',
        ]
            .filter(Boolean)
            .join(' · ')
        const event = OPERATIONS_NOTIFICATION_EVENTS.CHARTER_TERM_SHIP_REQUIRED
        await this.notificationOutbox.emit(
            {
                eventType: event,
                aggregateType: 'SHIP_CHARTER_ORDER',
                aggregateId: charter.id,
                dedupeKey: `${event}:${charter.id}`,
                payload: {
                    entityType: 'SHIP_CHARTER_ORDER',
                    entityId: charter.id,
                    purchaseOrderId: order.id,
                    orderNo: order.orderNo,
                    charterOrderNo: charter.charterOrderNo,
                    detailText,
                    actionRequired: true,
                    recipientPermissionCodes: ['operations.charter.manage'],
                },
            },
            tx,
        )
    }

    private toDateOnly(value?: string | Date | null): Date | undefined {
        if (!value) return undefined

        if (value instanceof Date) {
            return value
        }

        return new Date(`${value}T00:00:00.000Z`)
    }

    private dateRangeOfDay(value: Date) {
        const start = new Date(value)
        start.setUTCHours(0, 0, 0, 0)

        const end = new Date(value)
        end.setUTCHours(23, 59, 59, 999)

        return { start, end }
    }

    private readonly orderInclude = {
        supplier: true,
        termProfile: { include: { goodsOrigin: { select: { id: true, code: true, name: true } } } },

        contract: true,

        // Thuê tàu theo chuyến: mua hàng chỉ cần tiền bảo hiểm và giám định (vận hành nhập chi tiết).
        shipCharterOrders: {
            where: { status: { not: 'CANCELLED' as const } },
            orderBy: { createdAt: 'asc' as const },
            select: {
                id: true,
                charterOrderNo: true,
                status: true,
                laycanFrom: true,
                laycanTo: true,
                freightRateVndPerLiter: true,
                lossRatePercent: true,
                qtyBasis: true,
                productId: true,
                receivingWarehouseId: true,
                owner: { select: { name: true } },
                vessel: { select: { name: true } },
                insurances: { where: { status: { not: 'CANCELLED' as const } }, select: { premiumAmount: true } },
                inspections: { where: { status: { not: 'CANCELLED' as const } }, select: { feeAmount: true } },
            },
        },

        lines: {
            include: {
                product: true,
                receivingWarehouse: true,
            },
            orderBy: {
                createdAt: 'asc',
            },
        },

        receipts: {
            include: {
                warehouse: true,
                adjustmentRequests: { orderBy: { createdAt: 'desc' }, take: 1 },
                lines: {
                    orderBy: { lineNo: 'asc' },
                    include: { product: true },
                },
            },
            orderBy: {
                createdAt: 'desc',
            },
        },

        pricingRuns: {
            include: {
                stages: {
                    include: {
                        priceDays: {
                            orderBy: {
                                quoteDate: 'asc',
                            },
                        },

                        costs: true,

                        sheetRows: {
                            orderBy: {
                                sortOrder: 'asc',
                            },
                        },
                        lines: {
                            include: {
                                product: true,
                                supplierLocation: true,
                                purchaseOrderLine: true,
                            },
                            orderBy: {
                                createdAt: 'asc',
                            },
                        },
                    },
                },
            },
            orderBy: {
                createdAt: 'desc',
            },
        },

        shipments: {
            orderBy: {
                createdAt: 'desc',
            },
        },

        termLogisticsCosts: {
            include: {
                shipment: true,
                vendor: true,
                lines: true,
            },
            orderBy: {
                createdAt: 'desc',
            },
        },

        termOrderDocuments: {
            include: {
                lines: true,
            },
            orderBy: {
                createdAt: 'desc',
            },
        },

        termPaymentRequests: {
            include: {
                plan: PLAN_SUMMARY_INCLUDE,
                batchItems: {
                    include: {
                        batch: true,
                        bankTransaction: true,
                    },
                    orderBy: {
                        createdAt: 'desc',
                    },
                },
            },
            orderBy: {
                createdAt: 'desc',
            },
        },

        termBankInstructions: {
            include: {
                paymentRequest: true,
                bankTransaction: true,
            },
            orderBy: {
                createdAt: 'desc',
            },
        },

        termSupplierInvoices: {
            select: { id: true, invoiceSymbol: true, invoiceNo: true, invoiceDate: true, qtyActual: true, officialAmountBeforeVat: true, diffBeforeVat: true, adjustmentInvoiceNo: true, adjustmentInvoiceDate: true },
            orderBy: [{ invoiceDate: 'asc' as const }, { createdAt: 'asc' as const }],
        },
        termDossierItems: true,
        termDossierFiles: { orderBy: { createdAt: 'asc' } },
        termSettlementAdjustments: {
            include: {
                finalPricingStage: true,
                paymentRequest: { select: { id: true, requestNo: true, status: true } },
                bankTransaction: { select: { id: true, txnDate: true, amount: true, description: true, counterpartyName: true } },
            },
            orderBy: {
                createdAt: 'desc',
            },
        },
    } satisfies Prisma.PurchaseOrderInclude

    private getTermPeriod(orderDate: Date): string {
        const y = orderDate.getUTCFullYear()
        const m = String(orderDate.getUTCMonth() + 1).padStart(2, '0')

        return `${y}${m}`
    }

    private async generateOrderNo(tx: Prisma.TransactionClient, orderDate: Date, supplierCode: string): Promise<string> {
        const period = this.getTermPeriod(orderDate)

        const sequence = await tx.documentSequence.upsert({
            where: {
                moduleCode_period: {
                    moduleCode: 'PURCHASE_TERM',
                    period,
                },
            },
            create: {
                moduleCode: 'PURCHASE_TERM',
                period,
                currentNo: 1,
            },
            update: {
                currentNo: {
                    increment: 1,
                },
            },
        })

        const runningNo = String(sequence.currentNo).padStart(4, '0')
        return `TE${period}${runningNo}-${supplierCode}`
    }

    private async findValidPurchaseContract(db: Prisma.TransactionClient | PrismaService, supplierCustomerId: string, orderDate: Date) {
        const day = this.dateRangeOfDay(orderDate)

        return db.contract.findFirst({
            where: {
                customerId: supplierCustomerId,
                // Lọc theo cờ allowsTrading của loại hợp đồng (dữ liệu người dùng bật/tắt ở màn
                // quản lý loại HĐ), không theo id cứng — thêm loại HĐ mua bán mới không cần deploy.
                contractType: TRADING_CONTRACT_TYPE_WHERE,
                status: ContractStatus.Active,
                startDate: {
                    lte: day.end,
                },
                endDate: {
                    gte: day.start,
                },
                deletedAt: null,
            },
            orderBy: {
                endDate: 'asc',
            },
        })
    }

    /** Kiểm tra hợp đồng mua TERM còn hiệu lực + kiểu giá của NCC (màn tạo hồ sơ đổi mẫu nhập theo kiểu giá). */
    async validateContract(supplierCustomerId: string, orderDate?: string) {
        const [result, supplier] = await Promise.all([
            this.checkPurchaseContract(supplierCustomerId, orderDate),
            supplierCustomerId ? this.prisma.party.findUnique({ where: { id: supplierCustomerId }, select: { taxCode: true, code: true } }) : null,
        ])
        return { ...result, pricingMethod: pricingMethodOfSupplier(supplier) }
    }

    private async checkPurchaseContract(supplierCustomerId: string, orderDate?: string) {
        if (!supplierCustomerId) {
            throw new BadRequestException('SUPPLIER_CUSTOMER_ID_REQUIRED')
        }

        // Hôm nay theo giờ VN, không theo UTC (từ 0 đến 7 giờ sáng UTC vẫn là hôm qua).
        const today = vnDateKey()
        const date = this.toDateOnly(orderDate ?? today)!
        const day = this.dateRangeOfDay(date)
        const contract = await this.findValidPurchaseContract(this.prisma, supplierCustomerId, date)

        if (contract) {
            return {
                valid: true,
                contract: {
                    id: contract.id,
                    code: contract.code,
                    name: contract.name,
                    startDate: contract.startDate,
                    endDate: contract.endDate,
                    status: contract.status,
                },
            }
        }

        const purchaseContracts = await this.prisma.contract.findMany({
            where: {
                customerId: supplierCustomerId,
                // Lọc theo cờ allowsTrading của loại hợp đồng (dữ liệu người dùng bật/tắt ở màn
                // quản lý loại HĐ), không theo id cứng — thêm loại HĐ mua bán mới không cần deploy.
                contractType: TRADING_CONTRACT_TYPE_WHERE,
                deletedAt: null,
            },
            select: {
                id: true,
                code: true,
                startDate: true,
                endDate: true,
                status: true,
            },
        })

        const activeOtherTypeContract = await this.prisma.contract.findFirst({
            where: {
                customerId: supplierCustomerId,
                contractType: {
                    allowsTrading: false,
                    deletedAt: null,
                },
                status: ContractStatus.Active,
                startDate: {
                    lte: day.end,
                },
                endDate: {
                    gte: day.start,
                },
                deletedAt: null,
            },
            orderBy: {
                endDate: 'asc',
            },
            select: {
                id: true,
                code: true,
                contractTypeId: true,
                contractType: {
                    select: {
                        code: true,
                        name: true,
                    },
                },
                startDate: true,
                endDate: true,
                status: true,
            },
        })

        const reason = !purchaseContracts.length
            ? activeOtherTypeContract
                ? 'CONTRACT_TYPE_NOT_TERM_PURCHASE'
                : 'NO_PURCHASE_CONTRACT'
            : purchaseContracts.some((x) => x.status === ContractStatus.Active && x.endDate < day.start)
              ? 'EXPIRED_PURCHASE_CONTRACT'
              : purchaseContracts.some((x) => x.status === ContractStatus.Active && x.startDate > day.end)
                ? 'PURCHASE_CONTRACT_NOT_YET_EFFECTIVE'
              : 'NO_VALID_PURCHASE_CONTRACT'

        const message =
            reason === 'CONTRACT_TYPE_NOT_TERM_PURCHASE'
                ? `Đối tác có hợp đồng còn hiệu lực (${activeOtherTypeContract?.code}) nhưng không đúng loại hợp đồng mua bán xăng dầu.`
                : reason === 'NO_PURCHASE_CONTRACT'
                  ? 'Nhà cung cấp chưa có hợp đồng mua bán xăng dầu'
                  : reason === 'EXPIRED_PURCHASE_CONTRACT'
                    ? 'Hợp đồng mua bán xăng dầu của nhà cung cấp đã hết hạn tại ngày hồ sơ TERM.'
                    : reason === 'PURCHASE_CONTRACT_NOT_YET_EFFECTIVE'
                      ? 'Hợp đồng mua bán xăng dầu của nhà cung cấp chưa đến ngày hiệu lực tại ngày hồ sơ TERM.'
                      : 'Nhà cung cấp chưa có hợp đồng mua bán xăng dầu hợp lệ tại ngày hồ sơ TERM.'

        return {
            valid: false,
            reason,
            message,
            checkedDate: date.toISOString().slice(0, 10),
            activeOtherTypeContract,
            purchaseContracts: purchaseContracts.map((x) => ({
                ...x,
                startDate: x.startDate.toISOString().slice(0, 10),
                endDate: x.endDate.toISOString().slice(0, 10),
            })),
        }
    }

    async create(dto: CreateTermPurchaseOrderDto, actorId?: string | null) {
        if (!dto.lines?.length) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_LINES_REQUIRED')
        }

        const orderDate = this.toDateOnly(dto.orderDate)

        if (!orderDate) {
            throw new BadRequestException('ORDER_DATE_REQUIRED')
        }

        if (dto.goodsOriginId) {
            await this.ensureGoodsOrigin(dto.goodsOriginId)
        }

        const supplier = await this.prisma.party.findUnique({
            where: { id: dto.supplierCustomerId },
            include: { roles: { where: { role: PartyRoleType.SUPPLIER, validTo: null }, select: { id: true } } },
        })

        if (!supplier) {
            throw new BadRequestException('SUPPLIER_NOT_FOUND')
        }

        if (!supplier.roles.length) {
            throw new BadRequestException('PARTY_IS_NOT_SUPPLIER')
        }

        if (!supplier.code?.trim()) {
            throw new BadRequestException('SUPPLIER_CODE_REQUIRED_FOR_TERM_ORDER')
        }

        if (dto.supplierLocationId) {
            await this.ensureSupplierLocation(dto.supplierLocationId, dto.supplierCustomerId)
        }

        await this.validateLines(dto.lines, dto.supplierCustomerId, dto.supplierLocationId)
        const legalEntityId = await this.resolveLegalEntityId(dto.lines, dto.supplierLocationId)

        // Kiểu giá theo NCC (chỉ Hải Linh tính riêng); thông số phụ lục lấy theo lô trước của cùng NCC.
        const previousProfile = await this.prisma.termPurchaseProfile.findFirst({
            where: { purchaseOrder: { supplierCustomerId: dto.supplierCustomerId, bizType: PurchaseBizType.TERM } },
            orderBy: { purchaseOrder: { createdAt: 'desc' } },
            select: { pricingParams: true, provisionalDiscountVndPerLiter: true },
        })

        const pricingMethod = pricingMethodOfSupplier(supplier)
        // Hải Linh không có bảng giá tạm tính: đơn đặt hàng lập thẳng theo giá bán lẻ − chiết khấu tạm tính.
        const flowType = pricingMethod === 'HAI_LINH' ? TermPurchaseFlowType.DIRECT_ORDER : (dto.termFlowType ?? TermPurchaseFlowType.ESTIMATE_FIRST)

        const created = await this.prisma.$transaction(async (tx) => {
            const contract = await this.findValidPurchaseContract(tx, dto.supplierCustomerId, orderDate)

            if (!contract) {
                const validation = await this.validateContract(dto.supplierCustomerId, dto.orderDate)
                throw new BadRequestException(validation)
            }

            const orderNo = await this.generateOrderNo(tx, orderDate, supplier.code.trim())

            const order = await tx.purchaseOrder.create({
                data: {
                    orderNo,
                    legalEntityId,
                    bizType: PurchaseBizType.TERM,
                    orderType: PurchaseOrderType.SINGLE,
                    status: PurchaseOrderStatus.DRAFT,
                    paymentMode: PaymentMode.PREPAID,
                    paymentTermType: PaymentTermType.SAME_DAY,

                    supplierCustomerId: dto.supplierCustomerId,

                    orderDate,
                    expectedDate: this.toDateOnly(dto.expectedDate),

                    contractId: contract.id,
                    contractNo: contract.code,
                    deliveryLocation: dto.deliveryLocation?.trim() || supplier.defaultDeliveryLocation || null,

                    paymentNote: dto.paymentNote?.trim() || null,
                    note: dto.note?.trim() || null,
                    // Người lập đơn: nhận các thông báo gửi cho "người lập" (kho đã nhập, đã duyệt chi...).
                    createdById: actorId ?? null,
                    termProfile: {
                        create: {
                            flowType,
                            transportMode: dto.transportMode ?? TermTransportMode.SEA,
                            goodsOriginId: dto.goodsOriginId ?? null,
                            charterRequired: dto.transportMode === TermTransportMode.SEA && !!dto.charterVessel,
                            premiumUsdPerBbl:
                                dto.billInfo?.premium !== undefined && dto.billInfo.premium !== null
                                    ? new Prisma.Decimal(dto.billInfo.premium)
                                    : null,
                            pricingMethod,
                            pricingParams: previousProfile?.pricingParams ?? undefined,
                            provisionalDiscountVndPerLiter: previousProfile?.provisionalDiscountVndPerLiter ?? undefined,
                        },
                    },

                    lines: {
                        create: dto.lines.map((x, index) => ({
                            lineNo: index + 1,
                            productId: x.productId,
                            receivingWarehouseId: x.supplierLocationId ?? dto.supplierLocationId ?? null,
                            orderedQty: x.orderedQty,
                            unitPrice: x.unitPrice ?? null,
                            taxRate: x.taxRate ?? null,
                            discountAmount: x.discountAmount ?? 0,
                        })),
                    },
                },
                include: this.orderInclude,
            })

            if (dto.transportMode === TermTransportMode.SEA && dto.charterVessel) {
                await this.openCharterForTerm(tx, order.id)
            }

            // if (dto.billInfo) {
            //     await this.createInitialPricing(tx, order, dto.billInfo)
            // }

            return tx.purchaseOrder.findUniqueOrThrow({
                where: { id: order.id },
                include: this.orderInclude,
            })
        })

        const nextAction = await this.nextActionService.getNextAction(created.id)
        return PurchaseTermMapper.toOrderDetail(created, nextAction)
    }

    async list(query: ListTermPurchaseOrdersQueryDto) {
        const page = Math.max(Number(query.page || 1), 1)
        const pageSize = Math.min(Math.max(Number(query.pageSize || 20), 1), 100)

        const scopeStatus: Prisma.PurchaseOrderWhereInput['status'] =
            query.scope === 'OPEN'
                ? { notIn: [PurchaseOrderStatus.COMPLETED, PurchaseOrderStatus.CANCELLED] }
                : query.scope === 'COMPLETED' || query.scope === 'CANCELLED'
                  ? query.scope
                  : undefined
        const where: Prisma.PurchaseOrderWhereInput = {
            bizType: PurchaseBizType.TERM,
            status: query.status ?? scopeStatus,
            // DTO vốn đã nhận paymentMode nhưng where lại bỏ quên, nên bộ lọc trả trước /
            // trả sau bấm xong vẫn ra nguyên danh sách.
            paymentMode: query.paymentMode ?? undefined,
            supplierCustomerId: query.supplierCustomerId ?? undefined,
            termPaymentRequests: query.paymentStatus
                ? {
                      some: {
                          status:
                              query.paymentStatus === TermPaymentRequestStatus.PAID
                                  ? {
                                        in: [TermPaymentRequestStatus.PAID, TermPaymentRequestStatus.PARTIALLY_PAID],
                                    }
                                  : query.paymentStatus,
                      },
                  }
                : undefined,
            orderDate:
                query.fromDate || query.toDate
                    ? {
                          gte: query.fromDate ?? undefined,
                          lte: query.toDate ?? undefined,
                      }
                    : undefined,
            OR: query.keyword
                ? [
                      { orderNo: { contains: query.keyword, mode: 'insensitive' } },
                      { supplier: { name: { contains: query.keyword, mode: 'insensitive' } } },
                      { contractNo: { contains: query.keyword, mode: 'insensitive' } },
                      { paymentNote: { contains: query.keyword, mode: 'insensitive' } },
                      { note: { contains: query.keyword, mode: 'insensitive' } },
                      {
                          lines: {
                              some: {
                                  product: {
                                      name: { contains: query.keyword, mode: 'insensitive' },
                                  },
                              },
                          },
                      },
                  ]
                : undefined,
        }

        const [items, total] = await this.prisma.$transaction([
            this.prisma.purchaseOrder.findMany({
                where,
                include: this.orderInclude,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * pageSize,
                take: pageSize,
            }),
            this.prisma.purchaseOrder.count({ where }),
        ])

        // Việc đang mở trong hộp việc: hồ sơ đang chờ phòng nào, bước nào.
        const openTasks = items.length
            ? await this.prisma.workflowTask.findMany({
                  where: { flowCode: TERM_PURCHASE_FLOW_CODE, caseId: { in: items.map((i) => i.id) }, status: { in: ['OPEN', 'IN_PROGRESS'] } },
                  select: { caseId: true, stepKey: true, departmentKey: true, title: true, expectedAt: true },
                  orderBy: { expectedAt: 'asc' },
              })
            : []
        const stepLabel = new Map(TERM_PURCHASE_FLOW.steps.map((st) => [st.key, st.label]))

        // Số đơn mỗi tab (cùng bộ lọc, bỏ phần trạng thái).
        const { status: _status, ...countWhere } = where
        const statusCounts = await this.prisma.purchaseOrder.groupBy({ by: ['status'], where: countWhere, _count: { _all: true } })
        const countOf = (pick: (s: string) => boolean) => statusCounts.filter((c) => pick(c.status)).reduce((t, c) => t + c._count._all, 0)

        const mapped = await Promise.all(
            items.map(async (item) => {
                const nextAction = await this.nextActionService.getNextAction(item.id)
                const summary = termListSummary(PurchaseTermMapper.toOrderDetail(item, nextAction))
                return {
                    ...PurchaseTermMapper.toOrderListItem(item, nextAction),
                    ...summary,
                    waiting: openTasks
                        .filter((t) => t.caseId === item.id)
                        .map((t) => ({ stepKey: t.stepKey, departmentKey: t.departmentKey, label: stepLabel.get(t.stepKey) ?? t.title, title: t.title, expectedAt: t.expectedAt })),
                }
            }),
        )

        return {
            items: mapped,
            counts: {
                OPEN: countOf((st) => st !== 'COMPLETED' && st !== 'CANCELLED'),
                COMPLETED: countOf((st) => st === 'COMPLETED'),
                CANCELLED: countOf((st) => st === 'CANCELLED'),
                ALL: countOf(() => true),
            },
            total,
            page,
            pageSize,
            totalPages: Math.ceil(total / pageSize),
        }
    }

    async findById(id: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: {
                id,
                bizType: PurchaseBizType.TERM,
            },
            include: this.orderInclude,
        })

        if (!order) {
            throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
        }

        const nextAction = await this.nextActionService.getNextAction(order.id)
        return PurchaseTermMapper.toOrderDetail(order, nextAction)
    }

    async update(id: string, dto: UpdateTermPurchaseOrderDto) {
        const current = await this.prisma.purchaseOrder.findFirst({
            where: {
                id,
                bizType: PurchaseBizType.TERM,
            },
            include: {
                receipts: true,
                lines: true,
                termProfile: true,
            },
        })

        if (!current) {
            throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
        }

        if (current.status === PurchaseOrderStatus.CANCELLED || current.status === PurchaseOrderStatus.COMPLETED) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_NOT_EDITABLE')
        }

        if (current.receipts.length > 0) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_HAS_RECEIPT_NOT_EDITABLE')
        }

        if (dto.supplierLocationId && dto.supplierCustomerId) {
            await this.ensureSupplierLocation(dto.supplierLocationId, dto.supplierCustomerId)
        }

        if (dto.goodsOriginId) {
            await this.ensureGoodsOrigin(dto.goodsOriginId)
        }

        const currentDefaultWarehouseId =
            current.lines.length > 0 &&
            current.lines.every((line) => line.receivingWarehouseId === current.lines[0].receivingWarehouseId)
                ? current.lines[0].receivingWarehouseId
                : undefined
        const nextLines =
            dto.lines ??
            current.lines.map((line) => ({
                productId: line.productId,
                supplierLocationId: dto.supplierLocationId ?? line.receivingWarehouseId,
                orderedQty: Number(line.orderedQty),
            }))
        const defaultWarehouseId = dto.supplierLocationId ?? currentDefaultWarehouseId
        await this.validateLines(nextLines, dto.supplierCustomerId ?? current.supplierCustomerId, defaultWarehouseId)
        const legalEntityId = await this.resolveLegalEntityId(nextLines, defaultWarehouseId)

        const updated = await this.prisma.$transaction(async (tx) => {
            if (dto.lines) {
                await tx.purchaseOrderLine.deleteMany({
                    where: { purchaseOrderId: id },
                })
            } else if (dto.supplierLocationId) {
                await tx.purchaseOrderLine.updateMany({
                    where: { purchaseOrderId: id },
                    data: { receivingWarehouseId: dto.supplierLocationId },
                })
            }

            // Đổi NCC thì kiểu giá đổi theo NCC mới.
            const nextSupplier = dto.supplierCustomerId
                ? await tx.party.findUnique({ where: { id: dto.supplierCustomerId }, select: { taxCode: true, code: true } })
                : null
            const pricingMethod = nextSupplier ? pricingMethodOfSupplier(nextSupplier) : (current.termProfile?.pricingMethod ?? undefined)
            const forceDirect = pricingMethod === 'HAI_LINH'

            await tx.termPurchaseProfile.upsert({
                where: { purchaseOrderId: id },
                create: {
                    purchaseOrderId: id,
                    pricingMethod,
                    goodsOriginId: dto.goodsOriginId ?? null,
                    flowType: forceDirect ? TermPurchaseFlowType.DIRECT_ORDER : (dto.termFlowType ?? TermPurchaseFlowType.ESTIMATE_FIRST),
                    transportMode: dto.transportMode ?? TermTransportMode.SEA,
                    charterRequired:
                        (dto.transportMode ?? TermTransportMode.SEA) === TermTransportMode.SEA && !!dto.charterVessel,
                },
                update: {
                    pricingMethod: nextSupplier ? pricingMethod : undefined,
                    goodsOriginId: dto.goodsOriginId === undefined ? undefined : dto.goodsOriginId || null,
                    flowType: forceDirect ? TermPurchaseFlowType.DIRECT_ORDER : (dto.termFlowType ?? undefined),
                    transportMode: dto.transportMode ?? undefined,
                    charterRequired:
                        dto.charterVessel !== undefined || dto.transportMode !== undefined
                            ? (dto.transportMode ?? current.termProfile?.transportMode ?? TermTransportMode.SEA) ===
                                  TermTransportMode.SEA &&
                              (dto.charterVessel ?? current.termProfile?.charterRequired ?? false)
                            : undefined,
                },
            })

            const order = await tx.purchaseOrder.update({
                where: { id },
                data: {
                    legalEntityId,
                    supplierCustomerId: dto.supplierCustomerId ?? undefined,

                    orderType: PurchaseOrderType.SINGLE,

                    orderDate: dto.orderDate !== undefined ? this.toDateOnly(dto.orderDate) : undefined,

                    expectedDate: dto.expectedDate !== undefined ? this.toDateOnly(dto.expectedDate) : undefined,

                    contractNo: dto.contractNo ?? undefined,
                    deliveryLocation: dto.deliveryLocation ?? undefined,

                    paymentNote: dto.paymentNote ?? undefined,
                    note: dto.note ?? undefined,

                    lines: dto.lines
                        ? {
                              create: dto.lines.map((x, index) => ({
                                  lineNo: index + 1,
                                  productId: x.productId,
                                  receivingWarehouseId: x.supplierLocationId ?? defaultWarehouseId ?? null,
                                  orderedQty: x.orderedQty,
                                  unitPrice: x.unitPrice ?? null,
                                  taxRate: x.taxRate ?? null,
                                  discountAmount: x.discountAmount ?? 0,
                              })),
                          }
                        : undefined,
                },
                include: this.orderInclude,
            })

            // if (dto.billInfo || dto.lines) {
            //     await this.syncEstimatePricing(tx, order, dto.billInfo)
            // }

            // Sửa đơn sang "có thuê tàu": sinh lệnh thuê tàu nháp và báo vận hành như lúc tạo.
            const charterNow = await tx.termPurchaseProfile.findUnique({ where: { purchaseOrderId: id }, select: { charterRequired: true, transportMode: true } })
            if (charterNow?.charterRequired && charterNow.transportMode === TermTransportMode.SEA && !current.termProfile?.charterRequired) {
                await this.openCharterForTerm(tx, order.id)
            }

            return tx.purchaseOrder.findUniqueOrThrow({
                where: { id },
                include: this.orderInclude,
            })
        })

        const nextAction = await this.nextActionService.getNextAction(updated.id)
        return PurchaseTermMapper.toOrderDetail(updated, nextAction)
    }

    async cancel(id: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: {
                id,
                bizType: PurchaseBizType.TERM,
            },
            include: {
                receipts: true,
            },
        })

        if (!order) {
            throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
        }

        if (order.status === PurchaseOrderStatus.CANCELLED) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_ALREADY_CANCELLED')
        }

        if (order.status === PurchaseOrderStatus.COMPLETED) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_ALREADY_COMPLETED')
        }

        const hasConfirmedReceipt = order.receipts.some((x) => x.status === 'CONFIRMED')

        if (hasConfirmedReceipt) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_HAS_CONFIRMED_RECEIPT_CANNOT_CANCEL')
        }

        await this.prisma.$transaction(async (tx) => {
            await tx.purchaseOrder.update({
                where: { id },
                data: {
                    status: PurchaseOrderStatus.CANCELLED,
                },
            })
            // Đơn hủy thì lệnh thuê tàu chưa xác nhận (tự sinh theo đơn) cũng hủy theo, và đóng việc vận hành
            // đang chờ trên các lệnh của đơn. Lệnh đã xác nhận là tàu đã chốt thật: giữ lại để vận hành tự xử lý.
            const charters = await tx.shipCharterOrder.findMany({ where: { purchaseOrderId: id }, select: { id: true, status: true } })
            const pending = charters.filter((c) => c.status === 'DRAFT' || c.status === 'WAITING_CONFIRMATION').map((c) => c.id)
            if (pending.length) {
                await tx.shipCharterOrder.updateMany({ where: { id: { in: pending } }, data: { status: 'CANCELLED' } })
            }
            await this.notificationOutbox.resolveWorkItems(
                charters.map((c) => ({ sourceType: 'SHIP_CHARTER_ORDER', sourceId: c.id, actions: ['COMPLETE_TERM_CHARTER', 'REGISTER_CHARTER_COSTS'] })),
                tx,
            )
        })

        return this.findById(id)
    }

    async getNextAction(id: string) {
        return {
            nextAction: await this.nextActionService.getNextAction(id),
        }
    }

    async complete(id: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: {
                id,
                bizType: PurchaseBizType.TERM,
            },
            include: {
                receipts: true,
                pricingRuns: {
                    include: {
                        stages: true,
                    },
                },
            },
        })

        if (!order) {
            throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
        }

        const hasConfirmedReceipt = order.receipts.some((x) => x.status === 'CONFIRMED')

        if (!hasConfirmedReceipt) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_RECEIPT_REQUIRED')
        }

        const hasFinal = order.pricingRuns.some((run) => run.stages.some((s) => s.stageType === PricingStageType.FINAL))

        if (!hasFinal) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_FINAL_PRICING_REQUIRED')
        }

        await this.prisma.purchaseOrder.update({
            where: { id },
            data: {
                status: PurchaseOrderStatus.COMPLETED,
            },
        })

        return this.findById(id)
    }

    /*
    private async createInitialPricing(
        tx: Prisma.TransactionClient,
        order: any,
        billInfo: {
            premium?: number
        },
    ) {
        const premium = billInfo.premium !== undefined && billInfo.premium !== null ? new Prisma.Decimal(billInfo.premium) : null

        const run = await tx.purchasePricingRun.create({
            data: {
                purchaseOrderId: order.id,
                purchaseOrderLineId: null,
                supplierCustomerId: order.supplierCustomerId,
                productId: null,
                status: PricingRunStatus.DRAFT,
            },
            select: {
                id: true,
            },
        })

        const stage = await tx.purchasePricingStage.create({
            data: {
                runId: run.id,
                stageType: PricingStageType.ESTIMATE,
                premiumUsdPerBbl: premium,
            },
            select: {
                id: true,
            },
        })

        await tx.purchasePricingStageLine.createMany({
            data: order.lines.map((line: any) => ({
                stageId: stage.id,
                purchaseOrderLineId: line.id,
                productId: line.productId,
                supplierLocationId: line.receivingWarehouseId,
                qtyActual: line.orderedQty,
                premiumUsdPerBbl: premium,
            })),
        })
    }

    private async syncEstimatePricing(
        tx: Prisma.TransactionClient,
        order: any,
        billInfo?: {
            premium?: number
        },
    ) {
        const run = await tx.purchasePricingRun.findFirst({
            where: {
                purchaseOrderId: order.id,
                purchaseOrderLineId: null,
            },
            include: {
                stages: {
                    select: {
                        id: true,
                        stageType: true,
                        premiumUsdPerBbl: true,
                    },
                },
            },
        })

        if (!run) {
            await this.createInitialPricing(tx, order, billInfo ?? {})
            return
        }

        const currentStage = run.stages.find((x) => x.stageType === PricingStageType.ESTIMATE)

        const currentPremium = currentStage?.premiumUsdPerBbl ?? null

        const nextPremium = billInfo?.premium !== undefined && billInfo.premium !== null ? new Prisma.Decimal(billInfo.premium) : currentPremium

        const estimateStageId = currentStage
            ? currentStage.id
            : (
                  await tx.purchasePricingStage.create({
                      data: {
                          runId: run.id,
                          stageType: PricingStageType.ESTIMATE,
                          premiumUsdPerBbl: nextPremium,
                      },
                      select: {
                          id: true,
                      },
                  })
              ).id

        if (currentStage) {
            await tx.purchasePricingStage.update({
                where: { id: estimateStageId },
                data: {
                    premiumUsdPerBbl: nextPremium,
                },
            })
        }

        await tx.purchasePricingStageLine.deleteMany({
            where: {
                stageId: estimateStageId,
            },
        })

        await tx.purchasePricingStageLine.createMany({
            data: order.lines.map((line: any) => ({
                stageId: estimateStageId,
                purchaseOrderLineId: line.id,
                productId: line.productId,
                supplierLocationId: line.receivingWarehouseId,
                qtyActual: line.orderedQty,
                premiumUsdPerBbl: nextPremium,
            })),
        })
    }
        */

    private async validateLines(
        lines: Array<{
            productId: string
            supplierLocationId?: string | null
            orderedQty: number
        }>,
        supplierCustomerId: string,
        defaultLocationId?: string | null,
    ) {
        if (!lines.length) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_LINES_REQUIRED')
        }

        const productIds = [...new Set(lines.map((x) => x.productId))]

        const productCount = await this.prisma.product.count({
            where: {
                id: {
                    in: productIds,
                },
            },
        })

        if (productCount !== productIds.length) {
            throw new BadRequestException('INVALID_PRODUCT_IN_LINES')
        }

        for (const line of lines) {
            if (!line.productId) {
                throw new BadRequestException('PRODUCT_REQUIRED_IN_LINE')
            }

            if (!line.orderedQty || Number(line.orderedQty) <= 0) {
                throw new BadRequestException('ORDERED_QTY_MUST_BE_GT_ZERO')
            }

            const locId = line.supplierLocationId ?? defaultLocationId

            if (!locId) throw new BadRequestException('RECEIVING_WAREHOUSE_REQUIRED')
            await this.ensureSupplierLocation(locId, supplierCustomerId)
        }
    }

    private async resolveLegalEntityId(
        lines: Array<{ supplierLocationId?: string | null }>,
        defaultLocationId?: string | null,
    ) {
        const warehouseIds = [
            ...new Set(lines.map((line) => line.supplierLocationId ?? defaultLocationId).filter(Boolean) as string[]),
        ]
        if (!warehouseIds.length) throw new BadRequestException('RECEIVING_WAREHOUSE_REQUIRED')
        const warehouses = await this.prisma.warehouse.findMany({
            where: { id: { in: warehouseIds } },
            select: { id: true, legalEntityId: true },
        })
        if (warehouses.length !== warehouseIds.length) throw new BadRequestException('SUPPLIER_LOCATION_INVALID')
        const legalEntityIds = [...new Set(warehouses.map((warehouse) => warehouse.legalEntityId))]
        if (legalEntityIds.length !== 1) {
            throw new BadRequestException('PURCHASE_ORDER_WAREHOUSES_MUST_BELONG_TO_ONE_LEGAL_ENTITY')
        }
        return legalEntityIds[0]
    }

    private async ensureGoodsOrigin(goodsOriginId: string) {
        const origin = await this.prisma.goodsOrigin.findUnique({ where: { id: goodsOriginId }, select: { id: true } })
        if (!origin) {
            throw new BadRequestException('GOODS_ORIGIN_NOT_FOUND')
        }
    }

    private async ensureSupplierLocation(supplierLocationId: string, supplierCustomerId: string) {
        const location = await this.prisma.warehouse.findFirst({
            where: {
                id: supplierLocationId,
                parties: {
                    some: { partyId: supplierCustomerId, role: WarehousePartyRole.OPERATOR, validTo: null },
                },
            },
            select: {
                id: true,
            },
        })

        if (!location) {
            throw new BadRequestException('SUPPLIER_LOCATION_INVALID')
        }
    }

    /**
     * Giá Platts quanh ngày mốc T (chỉ đếm ngày có giá):
     * - `after = 0` – bảng tạm tính: `limit` ngày có giá trước T (tới T-1, không lấy ngày T).
     * - `after = 5` – bảng chính thức / bảng sếp: 5 ngày trước T, ngày T, 5 ngày sau (T±5).
     */
    async getPlattsAverage(productId: string, baseDate: string, limit = 11, after = 0) {
        const rows = await findPlattsWindow(this.prisma, productId, baseDate, limit, after)
        if (!rows.length) return { avgPriceUsdPerBbl: null, items: [] }
        const avg = rows.reduce((sum, x) => sum + x.priceUsdPerBbl, 0) / rows.length
        return {
            avgPriceUsdPerBbl: Math.round((avg + Number.EPSILON) * 1000) / 1000,
            items: rows,
        }
    }
}
