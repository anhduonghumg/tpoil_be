import { BadRequestException, Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { buildDiscrepancies, countDiscrepancies } from './misa-discrepancies'
import { normInvoiceNo, parseMisaLedger, type MisaLedgerRow } from './misa-ledger.parser'
import { reconcileMisa, type MatchStatus, type MoveKind, type MoveResult, type SystemInvoiceLine, type SystemMove } from './misa-reconciliation.logic'

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/
const vnDay = (at: Date) => new Date(at.getTime() + 7 * 3600_000).toISOString().slice(0, 10)
/** So tên hàng MISA với tên hàng hệ thống: "Dầu Điêzen 0,05S Mức 2" = "Dầu Điêzen 0.05S Mức 2". */
const normName = (value: string) => value.toLowerCase().replace(/,/g, '.').replace(/\s+/g, ' ').trim()

export type CardRow = {
    key: string
    date: string
    direction: 'IN' | 'OUT'
    kind: MoveKind
    kindLabel: string
    inQty: number
    outQty: number
    balance: number
    plate: string
    driver: string
    partnerCode: string
    partnerName: string
    docNo: string
    orderNo: string
    takeMode: string
    status: MatchStatus
    note: string
    invoiceNos: string[]
    customerName: string
    purchase: MoveResult['purchase']
    systemQty: number | null
    misaQty: number | null
    invoiceKeys: string[]
}

export type CardProduct = {
    product: { id: string; code: string; name: string }
    opening: number
    inQty: number
    outQty: number
    closing: number
    rows: CardRow[]
}

export type CardSummary = {
    key: string
    supplier: { id: string | null; code: string; name: string }
    warehouse: { id: string; code: string; name: string }
    rowCount: number
    statusCounts: Partial<Record<MatchStatus, number>>
    products: Array<{ productId: string; productName: string; opening: number; inQty: number; outQty: number; closing: number }>
}

const KIND_LABEL: Record<MoveKind, string> = {
    RECEIPT: 'Nhập mua',
    DELIVERY: 'Xuất bán',
    SALE_RETURN: 'Nhập trả lại',
    TRANSFER_IN: 'Nhập chuyển kho',
    TRANSFER_OUT: 'Xuất chuyển kho',
    ADJUSTMENT: 'Điều chỉnh',
    OWNERSHIP: 'Chuyển chủ sở hữu',
    OPENING: 'Tồn đầu khai báo',
    OTHER: 'Khác',
}
const UNKNOWN_SUPPLIER = 'none'

/** Sổ MISA người dùng gửi kèm request: chỉ đọc trong bộ nhớ, không lưu file hay dữ liệu của sổ. */
export type LedgerInput = {
    buffer: Buffer
    fileName: string
    /** Ghép mã hàng MISA người dùng tự chọn (đè lên ghép tự động; null = bỏ ghép). */
    mapping?: Record<string, string | null>
}
type LoadedLedger = { fileName: string; title: string | null; rows: MisaLedgerRow[]; mapping: Record<string, string>; codes: Map<string, string> }

/**
 * Đối soát hệ thống – MISA theo tháng: đọc "Sổ chi tiết vật tư hàng hóa" người dùng tải lên (không lưu lại),
 * ghép với chứng từ kho của hệ thống và dựng thẻ kho theo NCC × kho (mỗi mặt hàng một bảng) có cột số liệu MISA,
 * kết quả ghép và danh sách chỗ lệch. Số lượng là lít thực tế ở cả hai bên.
 */
@Injectable()
export class MisaReconciliationService {
    constructor(private readonly prisma: PrismaService) {}

    private period(month: string) {
        if (!MONTH.test(month ?? '')) throw new BadRequestException('Kỳ phải có dạng YYYY-MM.')
        const [year, monthNo] = month.split('-').map(Number)
        const fromAt = new Date(`${month}-01T00:00:00+07:00`)
        const next = monthNo === 12 ? `${year + 1}-01` : `${year}-${String(monthNo + 1).padStart(2, '0')}`
        const toAt = new Date(`${next}-01T00:00:00+07:00`)
        return { month, fromAt, toAt, fromDay: `${month}-01`, toDay: vnDay(new Date(toAt.getTime() - 1)) }
    }

    /** Đọc sổ MISA trong bộ nhớ, kiểm tra đúng tháng, ghép mã hàng MISA → hàng của mình (theo tên / mã, rồi theo người dùng chọn). */
    private async loadLedger(month: string, input?: LedgerInput): Promise<LoadedLedger | null> {
        if (!input) return null
        const ledger = parseMisaLedger(input.buffer)
        if (ledger.month && ledger.month !== month) {
            throw new BadRequestException(`Sổ MISA là của tháng ${ledger.month.slice(5)}/${ledger.month.slice(0, 4)}, không phải tháng đang chọn.`)
        }
        const outside = ledger.rows.filter((row) => row.date && row.date.slice(0, 7) !== month).length
        if (outside > ledger.rows.length / 2) throw new BadRequestException('Phần lớn chứng từ trong file không thuộc tháng đang chọn.')

        const products = await this.prisma.product.findMany({ select: { id: true, code: true, name: true } })
        const productIds = new Set(products.map((product) => product.id))
        const mapping: Record<string, string> = {}
        for (const item of ledger.products) {
            const hit = products.find((product) => normName(product.name) === normName(item.name))?.id
                ?? products.find((product) => normName(product.code ?? '') === normName(item.code))?.id
            if (hit) mapping[item.code] = hit
        }
        for (const [code, productId] of Object.entries(input.mapping ?? {})) {
            if (productId && productIds.has(productId)) mapping[code] = productId
            else if (productId === null) delete mapping[code]
        }
        return {
            fileName: input.fileName,
            title: ledger.title,
            rows: ledger.rows,
            mapping,
            codes: new Map(ledger.products.map((item) => [item.code, item.name])),
        }
    }

    // ---------- Đối soát ----------

    /** Tổng quan tháng: sổ MISA (nếu gửi kèm), ghép mã hàng, các thẻ NCC × kho và các chỗ lệch. */
    async overview(month: string, input?: LedgerInput) {
        const built = await this.build(month, input)
        return {
            month,
            ledger: built.ledgerInfo,
            mapping: built.mapping,
            products: built.productList,
            cards: built.cards.map((card) => ({
                ...card.summary,
                discrepancyCount: built.discrepancies.filter((item) => item.cardKeys.includes(card.summary.key)).length,
            })),
            discrepancies: built.discrepancies,
            discrepancyCounts: countDiscrepancies(built.discrepancies),
        }
    }

    async card(month: string, cardKey: string, input?: LedgerInput) {
        const built = await this.build(month, input)
        const card = built.cards.find((item) => item.summary.key === cardKey)
        if (!card) throw new BadRequestException('Không có thẻ kho này trong tháng.')
        return {
            month,
            hasLedger: !!built.ledgerInfo,
            summary: card.summary,
            products: card.products,
            discrepancies: built.discrepancies.filter((item) => item.cardKeys.includes(cardKey)),
        }
    }

    private async build(month: string, input?: LedgerInput) {
        const period = this.period(month)
        const loaded = await this.loadLedger(month, input)
        const ledger = loaded?.rows ?? []
        const mapping = loaded?.mapping ?? {}

        const legalEntities = await this.prisma.legalEntity.findMany({ select: { partyId: true } })
        const ownFilter = legalEntities.length
            ? Prisma.sql`e."ownerPartyId" IN (${Prisma.join(legalEntities.map((entity) => Prisma.sql`${entity.partyId}::uuid`))})`
            : Prisma.sql`FALSE`

        type EntryRow = {
            postingId: string; postingNo: string; warehouseId: string; productId: string; supplierPartyId: string | null; qty: Prisma.Decimal
            effectiveAt: Date; goodsReceiptId: string | null; salesDeliveryId: string | null; salesReturnId: string | null
            stockAdjustmentId: string | null; movementDispatchId: string | null; movementArrivalId: string | null
            ownershipTransferId: string | null; openingBalanceBatchId: string | null; reversalOfId: string | null
        }
        type OpeningRow = { warehouseId: string; productId: string; supplierPartyId: string | null; qty: Prisma.Decimal }
        const [entries, openings] = await Promise.all([
            this.prisma.$queryRaw<EntryRow[]>(Prisma.sql`
                SELECT e."postingId", p."postingNo", e."warehouseId", e."productId", l."supplierPartyId", SUM(e."actualQtyDelta") AS qty,
                    p."effectiveAt", p."goodsReceiptId", p."salesDeliveryId", p."salesReturnId", p."stockAdjustmentId",
                    p."movementDispatchId", p."movementArrivalId", p."ownershipTransferId", p."openingBalanceBatchId", p."reversalOfId"
                FROM "InventoryLedgerEntry" e
                JOIN "InventoryLot" l ON l.id = e."inventoryLotId"
                JOIN "InventoryPosting" p ON p.id = e."postingId"
                WHERE e."effectiveAt" >= ${period.fromAt} AND e."effectiveAt" < ${period.toAt} AND ${ownFilter}
                GROUP BY e."postingId", p.id, e."warehouseId", e."productId", l."supplierPartyId"
                HAVING SUM(e."actualQtyDelta") <> 0
            `),
            this.prisma.$queryRaw<OpeningRow[]>(Prisma.sql`
                SELECT e."warehouseId", e."productId", l."supplierPartyId", SUM(e."actualQtyDelta") AS qty
                FROM "InventoryLedgerEntry" e
                JOIN "InventoryLot" l ON l.id = e."inventoryLotId"
                WHERE e."effectiveAt" < ${period.fromAt} AND ${ownFilter}
                GROUP BY e."warehouseId", e."productId", l."supplierPartyId"
                HAVING SUM(e."actualQtyDelta") <> 0
            `),
        ])

        // Bút toán đảo cùng tháng với chứng từ gốc thì cả hai triệt tiêu: bỏ cả cặp.
        const postingIds = new Set(entries.map((entry) => entry.postingId))
        const reversedInMonth = new Set(entries.filter((entry) => entry.reversalOfId && postingIds.has(entry.reversalOfId)).map((entry) => entry.reversalOfId!))
        const activeEntries = entries.filter((entry) => !reversedInMonth.has(entry.postingId) && !(entry.reversalOfId && reversedInMonth.has(entry.reversalOfId)))

        const ids = (pick: (entry: EntryRow) => string | null) => [...new Set(activeEntries.map(pick).filter((id): id is string => !!id))]
        const invoiceSelect = { select: { misaInvoiceNo: true, invoiceNoInternal: true, status: true } } as const
        const [deliveries, receipts, returns, adjustments, dispatches, arrivals, transfers] = await Promise.all([
            this.prisma.salesDelivery.findMany({
                where: { id: { in: ids((entry) => entry.salesDeliveryId) } },
                select: {
                    id: true, deliveryNo: true, issueDocNo: true, vehiclePlate: true, driverName: true, withdrawalRequestId: true,
                    vehicle: { select: { licensePlate: true } }, driver: { select: { fullName: true } },
                    salesOrder: { select: { id: true, orderNo: true, kind: true, customer: { select: { code: true, name: true } } } },
                    lines: { select: { orderLine: { select: { productId: true } }, invoiceLines: { select: { invoice: invoiceSelect } } } },
                },
            }),
            this.prisma.goodsReceipt.findMany({
                where: { id: { in: ids((entry) => entry.goodsReceiptId) } },
                select: {
                    id: true, receiptNo: true,
                    vehicle: { select: { licensePlate: true } }, driver: { select: { fullName: true } },
                    supplier: { select: { code: true, name: true, taxCode: true } },
                    purchaseOrder: { select: { orderNo: true, supplierInvoices: { select: { invoiceNo: true } } } },
                },
            }),
            this.prisma.salesReturn.findMany({
                where: { id: { in: ids((entry) => entry.salesReturnId) } },
                select: {
                    id: true, returnNo: true,
                    salesOrder: { select: { id: true, orderNo: true, kind: true, customer: { select: { code: true, name: true } } } },
                    delivery: {
                        select: {
                            vehiclePlate: true, driverName: true, withdrawalRequestId: true,
                            lines: { select: { orderLine: { select: { productId: true } }, invoiceLines: { select: { invoice: invoiceSelect } } } },
                        },
                    },
                },
            }),
            this.prisma.stockAdjustment.findMany({ where: { id: { in: ids((entry) => entry.stockAdjustmentId) } }, select: { id: true, adjustmentNo: true, reasonCode: true } }),
            this.prisma.inventoryDispatch.findMany({
                where: { id: { in: ids((entry) => entry.movementDispatchId) } },
                select: { id: true, dispatchNo: true, movement: { select: { movementNo: true, toWarehouse: { select: { code: true, name: true } }, vehicle: { select: { licensePlate: true } }, driver: { select: { fullName: true } } } } },
            }),
            this.prisma.inventoryArrival.findMany({
                where: { id: { in: ids((entry) => entry.movementArrivalId) } },
                select: { id: true, arrivalNo: true, movement: { select: { movementNo: true, fromWarehouse: { select: { code: true, name: true } }, vehicle: { select: { licensePlate: true } }, driver: { select: { fullName: true } } } } },
            }),
            this.prisma.ownershipTransfer.findMany({
                where: { id: { in: ids((entry) => entry.ownershipTransferId) } },
                select: { id: true, transferNo: true, fromOwner: { select: { code: true, name: true } }, toOwner: { select: { code: true, name: true } } },
            }),
        ])

        // HĐ theo đơn / lệnh rút: dùng khi dòng giao chưa gắn thẳng với dòng HĐ (HĐ lập theo đơn, theo lô).
        const orderIds = [...new Set([...deliveries.map((item) => item.salesOrder.id), ...returns.map((item) => item.salesOrder.id)])]
        const misaSaleNos = [...new Set(ledger.filter((row) => row.kind === 'SALE' || row.kind === 'SALE_RETURN').map((row) => row.invoiceNo).filter(Boolean))]
        const invoiceLineSelect = {
            productId: true, qty: true, lineTotal: true,
            invoice: {
                select: {
                    misaInvoiceNo: true, misaSerial: true, invoiceNoInternal: true, status: true, invoiceDate: true, salesOrderId: true,
                    withdrawalRequestId: true, documentType: true, adjustmentDirection: true, customer: { select: { code: true, name: true } },
                },
            },
        } as const
        const invoiceLines = await this.prisma.salesInvoiceLine.findMany({
            where: {
                invoice: {
                    misaInvoiceNo: { not: null },
                    status: { in: ['ISSUED', 'REPLACED', 'CANCELLED'] },
                    OR: [
                        { invoiceDate: { gte: new Date(`${period.fromDay}T00:00:00.000Z`), lte: new Date(`${period.toDay}T00:00:00.000Z`) } },
                        { misaInvoiceNo: { in: misaSaleNos } },
                        ...(misaSaleNos.length ? [{ misaInvoiceNo: { in: misaSaleNos.map((no) => normInvoiceNo(no).padStart(8, '0')) } }] : []),
                        { salesOrderId: { in: orderIds } },
                    ],
                },
            },
            select: invoiceLineSelect,
        })
        const displayNo = (invoice: { misaInvoiceNo: string | null; invoiceNoInternal: string }) => invoice.misaInvoiceNo || invoice.invoiceNoInternal
        const orderInvoices = new Map<string, Array<{ no: string; status: string; productId: string; withdrawalRequestId: string | null }>>()
        for (const line of invoiceLines) {
            if (!line.invoice.salesOrderId) continue
            const list = orderInvoices.get(line.invoice.salesOrderId) ?? []
            list.push({ no: displayNo(line.invoice), status: line.invoice.status, productId: line.productId, withdrawalRequestId: line.invoice.withdrawalRequestId })
            orderInvoices.set(line.invoice.salesOrderId, list)
        }
        const systemInvoiceLines: SystemInvoiceLine[] = invoiceLines.map((line) => {
            const sign = line.invoice.documentType === 'ADJUSTMENT' && line.invoice.adjustmentDirection === 'DECREASE' ? -1 : 1
            return {
                no: displayNo(line.invoice),
                serial: line.invoice.misaSerial ?? '',
                date: line.invoice.invoiceDate.toISOString().slice(0, 10),
                // Hóa đơn bị thay thế không còn hiệu lực (HĐ thay thế đã tính riêng).
                status: line.invoice.status === 'REPLACED' ? 'CANCELLED' : line.invoice.status,
                customerCode: line.invoice.customer.code ?? '',
                customerName: line.invoice.customer.name,
                productId: line.productId,
                qty: sign * Number(line.qty),
                amount: sign * Number(line.lineTotal),
            }
        })
        const invoicesOf = (
            lines: Array<{ orderLine: { productId: string }; invoiceLines: Array<{ invoice: { misaInvoiceNo: string | null; invoiceNoInternal: string; status: string } }> }>,
            productId: string,
            salesOrderId: string,
            withdrawalRequestId: string | null,
        ) => {
            const direct = lines.filter((line) => line.orderLine.productId === productId).flatMap((line) => line.invoiceLines.map((item) => item.invoice))
            const found = direct.length
                ? direct.map((invoice) => ({ no: displayNo(invoice), status: invoice.status }))
                : (orderInvoices.get(salesOrderId) ?? [])
                    .filter((invoice) => invoice.productId === productId && (!withdrawalRequestId || !invoice.withdrawalRequestId || invoice.withdrawalRequestId === withdrawalRequestId))
            const unique = new Map(found.map((invoice) => [invoice.no, { no: invoice.no, status: invoice.status === 'REPLACED' ? 'CANCELLED' : invoice.status }]))
            return [...unique.values()]
        }

        // ---------- Thẻ NCC × kho ----------
        const warehouseIds = new Set([...activeEntries, ...openings].map((row) => row.warehouseId))
        const supplierIds = new Set([...activeEntries, ...openings].map((row) => row.supplierPartyId).filter((id): id is string => !!id))
        const productIds = new Set([...activeEntries, ...openings].map((row) => row.productId))
        for (const productId of Object.values(mapping)) productIds.add(productId)
        const [warehouses, suppliers, products, allProducts] = await Promise.all([
            this.prisma.warehouse.findMany({ where: { id: { in: [...warehouseIds] } }, select: { id: true, code: true, name: true } }),
            this.prisma.party.findMany({ where: { id: { in: [...supplierIds] } }, select: { id: true, code: true, name: true, taxCode: true } }),
            this.prisma.product.findMany({ where: { id: { in: [...productIds] } }, select: { id: true, code: true, name: true } }),
            this.prisma.product.findMany({ where: { status: 'ACTIVE' }, orderBy: { code: 'asc' }, select: { id: true, code: true, name: true } }),
        ])
        const warehouseById = new Map(warehouses.map((item) => [item.id, item]))
        const supplierById = new Map(suppliers.map((item) => [item.id, item]))
        const productById = new Map(products.map((item) => [item.id, { ...item, code: item.code ?? '' }]))
        const cardKeyOf = (supplierId: string | null, warehouseId: string) => `${supplierId ?? UNKNOWN_SUPPLIER}:${warehouseId}`

        const deliveryById = new Map(deliveries.map((item) => [item.id, item]))
        const receiptById = new Map(receipts.map((item) => [item.id, item]))
        const returnById = new Map(returns.map((item) => [item.id, item]))
        const adjustmentById = new Map(adjustments.map((item) => [item.id, item]))
        const dispatchById = new Map(dispatches.map((item) => [item.id, item]))
        const arrivalById = new Map(arrivals.map((item) => [item.id, item]))
        const transferById = new Map(transfers.map((item) => [item.id, item]))

        const moves: SystemMove[] = activeEntries.map((entry) => {
            const qty = Number(entry.qty)
            const supplier = entry.supplierPartyId ? supplierById.get(entry.supplierPartyId) : undefined
            const base: SystemMove = {
                key: `${entry.postingId}:${entry.warehouseId}:${entry.productId}:${entry.supplierPartyId ?? UNKNOWN_SUPPLIER}`,
                cardKey: cardKeyOf(entry.supplierPartyId, entry.warehouseId),
                date: vnDay(entry.effectiveAt),
                at: entry.effectiveAt.getTime(),
                kind: 'OTHER',
                productId: entry.productId,
                inQty: qty > 0 ? qty : 0,
                outQty: qty < 0 ? -qty : 0,
                docNo: entry.postingNo,
                orderNo: '',
                plate: '',
                driver: '',
                partnerCode: '',
                partnerName: '',
                orderKind: null,
                invoices: [],
                supplierInvoiceNos: [],
                supplierTaxCode: supplier?.taxCode ?? '',
                cardSupplierCode: supplier?.code ?? '',
                warehouseName: warehouseById.get(entry.warehouseId)?.name ?? '',
            }
            const delivery = entry.salesDeliveryId ? deliveryById.get(entry.salesDeliveryId) : undefined
            if (delivery) {
                return {
                    ...base,
                    kind: 'DELIVERY',
                    docNo: delivery.issueDocNo || delivery.deliveryNo,
                    orderNo: delivery.salesOrder.orderNo,
                    plate: delivery.vehiclePlate || delivery.vehicle?.licensePlate || '',
                    driver: delivery.driverName || delivery.driver?.fullName || '',
                    partnerCode: delivery.salesOrder.customer.code ?? '',
                    partnerName: delivery.salesOrder.customer.name,
                    orderKind: delivery.salesOrder.kind,
                    invoices: invoicesOf(delivery.lines, entry.productId, delivery.salesOrder.id, delivery.withdrawalRequestId),
                }
            }
            const receipt = entry.goodsReceiptId ? receiptById.get(entry.goodsReceiptId) : undefined
            if (receipt) {
                return {
                    ...base,
                    kind: 'RECEIPT',
                    docNo: receipt.receiptNo,
                    orderNo: receipt.purchaseOrder?.orderNo ?? '',
                    plate: receipt.vehicle?.licensePlate ?? '',
                    driver: receipt.driver?.fullName ?? '',
                    partnerCode: receipt.supplier.code ?? '',
                    partnerName: receipt.supplier.name,
                    orderKind: 'SINGLE',
                    supplierInvoiceNos: receipt.purchaseOrder?.supplierInvoices.map((invoice) => invoice.invoiceNo) ?? [],
                    supplierTaxCode: receipt.supplier.taxCode ?? base.supplierTaxCode,
                }
            }
            const salesReturn = entry.salesReturnId ? returnById.get(entry.salesReturnId) : undefined
            if (salesReturn) {
                return {
                    ...base,
                    kind: 'SALE_RETURN',
                    docNo: salesReturn.returnNo,
                    orderNo: salesReturn.salesOrder.orderNo,
                    plate: salesReturn.delivery.vehiclePlate ?? '',
                    driver: salesReturn.delivery.driverName ?? '',
                    partnerCode: salesReturn.salesOrder.customer.code ?? '',
                    partnerName: salesReturn.salesOrder.customer.name,
                    orderKind: salesReturn.salesOrder.kind,
                    invoices: invoicesOf(salesReturn.delivery.lines, entry.productId, salesReturn.salesOrder.id, salesReturn.delivery.withdrawalRequestId),
                }
            }
            const adjustment = entry.stockAdjustmentId ? adjustmentById.get(entry.stockAdjustmentId) : undefined
            if (adjustment) return { ...base, kind: 'ADJUSTMENT', docNo: adjustment.adjustmentNo, partnerName: adjustment.reasonCode }
            const dispatch = entry.movementDispatchId ? dispatchById.get(entry.movementDispatchId) : undefined
            if (dispatch) {
                return {
                    ...base, kind: 'TRANSFER_OUT', docNo: dispatch.movement.movementNo,
                    plate: dispatch.movement.vehicle?.licensePlate ?? '', driver: dispatch.movement.driver?.fullName ?? '',
                    partnerCode: dispatch.movement.toWarehouse?.code ?? '', partnerName: dispatch.movement.toWarehouse?.name ?? '',
                }
            }
            const arrival = entry.movementArrivalId ? arrivalById.get(entry.movementArrivalId) : undefined
            if (arrival) {
                return {
                    ...base, kind: 'TRANSFER_IN', docNo: arrival.movement.movementNo,
                    plate: arrival.movement.vehicle?.licensePlate ?? '', driver: arrival.movement.driver?.fullName ?? '',
                    partnerCode: arrival.movement.fromWarehouse?.code ?? '', partnerName: arrival.movement.fromWarehouse?.name ?? '',
                }
            }
            const transfer = entry.ownershipTransferId ? transferById.get(entry.ownershipTransferId) : undefined
            if (transfer) {
                const other = qty > 0 ? transfer.fromOwner : transfer.toOwner
                return { ...base, kind: 'OWNERSHIP', docNo: transfer.transferNo, partnerCode: other.code ?? '', partnerName: other.name }
            }
            if (entry.openingBalanceBatchId) return { ...base, kind: 'OPENING' }
            return { ...base, partnerName: entry.reversalOfId ? 'Bút toán đảo chứng từ tháng trước' : '' }
        })

        const productOf = (code: string) => mapping[code] ?? null
        const reconciled = reconcileMisa({
            ledger,
            productOf,
            productName: (id) => productById.get(id)?.name ?? allProducts.find((item) => item.id === id)?.name ?? '',
            moves,
            invoiceLines: systemInvoiceLines,
            hasLedger: !!loaded,
        })

        // Dựng thẻ: tồn đầu + các dòng theo ngày (nhập trước xuất), tồn chạy theo mặt hàng.
        type CardBuild = { summary: CardSummary; byProduct: Map<string, CardProduct> }
        const cards = new Map<string, CardBuild>()
        const cardOf = (supplierId: string | null, warehouseId: string) => {
            const key = cardKeyOf(supplierId, warehouseId)
            let card = cards.get(key)
            if (!card) {
                const supplier = supplierId ? supplierById.get(supplierId) : undefined
                const warehouse = warehouseById.get(warehouseId)
                card = {
                    summary: {
                        key,
                        supplier: { id: supplierId, code: supplier?.code ?? '', name: supplier?.name ?? 'Chưa rõ NCC' },
                        warehouse: { id: warehouseId, code: warehouse?.code ?? '', name: warehouse?.name ?? '' },
                        rowCount: 0,
                        statusCounts: {},
                        products: [],
                    },
                    byProduct: new Map(),
                }
                cards.set(key, card)
            }
            return card
        }
        const productOfCard = (card: CardBuild, productId: string) => {
            let item = card.byProduct.get(productId)
            if (!item) {
                const product = productById.get(productId) ?? { id: productId, code: '', name: '' }
                item = { product, opening: 0, inQty: 0, outQty: 0, closing: 0, rows: [] }
                card.byProduct.set(productId, item)
            }
            return item
        }
        for (const opening of openings) productOfCard(cardOf(opening.supplierPartyId, opening.warehouseId), opening.productId).opening += Number(opening.qty)
        for (const move of [...moves].sort((a, b) => a.date.localeCompare(b.date) || (b.inQty > 0 ? 1 : 0) - (a.inQty > 0 ? 1 : 0) || a.at - b.at)) {
            const [supplierKey, warehouseId] = move.cardKey.split(':')
            const card = cardOf(supplierKey === UNKNOWN_SUPPLIER ? null : supplierKey, warehouseId)
            const item = productOfCard(card, move.productId)
            const outcome = reconciled.results.get(move.key) ?? { status: 'NOT_TRACKED' as const, note: '', invoiceNos: [], customerName: '', purchase: null }
            item.inQty += move.inQty
            item.outQty += move.outQty
            item.rows.push({
                key: move.key,
                date: move.date,
                direction: move.inQty > 0 ? 'IN' : 'OUT',
                kind: move.kind,
                kindLabel: KIND_LABEL[move.kind],
                inQty: move.inQty,
                outQty: move.outQty,
                balance: 0,
                plate: move.plate,
                driver: move.driver,
                partnerCode: move.partnerCode,
                partnerName: move.partnerName,
                docNo: move.docNo,
                orderNo: move.orderNo,
                takeMode: move.orderKind === 'LOT' ? 'Lấy nhiều lần' : move.orderKind ? 'Lấy 1 lần 100%' : '',
                status: outcome.status,
                note: outcome.note,
                invoiceNos: outcome.invoiceNos,
                customerName: outcome.customerName || (move.kind === 'DELIVERY' || move.kind === 'SALE_RETURN' ? move.partnerName : ''),
                purchase: outcome.purchase,
                systemQty: outcome.systemQty ?? null,
                misaQty: outcome.misaQty ?? null,
                invoiceKeys: outcome.invoiceKeys ?? [],
            })
            card.summary.rowCount++
            card.summary.statusCounts[outcome.status] = (card.summary.statusCounts[outcome.status] ?? 0) + 1
        }
        const builtCards = [...cards.values()].map((card) => {
            const productsOfCard = [...card.byProduct.values()]
                .filter((item) => item.rows.length || Math.abs(item.opening) > 0.0005)
                .sort((a, b) => a.product.name.localeCompare(b.product.name, 'vi'))
            for (const item of productsOfCard) {
                let running = item.opening
                for (const row of item.rows) {
                    running += row.inQty - row.outQty
                    row.balance = running
                }
                item.closing = running
            }
            card.summary.products = productsOfCard.map((item) => ({
                productId: item.product.id, productName: item.product.name, opening: item.opening, inQty: item.inQty, outQty: item.outQty, closing: item.closing,
            }))
            return { summary: card.summary, products: productsOfCard }
        })
            .filter((card) => card.products.length)
            .sort((a, b) => a.summary.supplier.code.localeCompare(b.summary.supplier.code) || a.summary.warehouse.name.localeCompare(b.summary.warehouse.name, 'vi'))

        // Chưa tải sổ thì chưa đối soát: không báo lệch.
        const discrepancies = loaded
            ? buildDiscrepancies({
                cards: builtCards,
                invoiceChecks: reconciled.invoiceChecks,
                unmatched: reconciled.unmatched,
                productNameOfMisa: (code) => {
                    const id = mapping[code]
                    return id ? productById.get(id)?.name ?? allProducts.find((item) => item.id === id)?.name ?? null : null
                },
            })
            : []
        return {
            discrepancies,
            ledgerInfo: loaded ? { fileName: loaded.fileName, title: loaded.title, rowCount: loaded.rows.length } : null,
            mapping: [...(loaded?.codes ?? new Map<string, string>()).entries()].map(([code, name]) => ({ code, name, productId: mapping[code] ?? null })),
            productList: allProducts.map((item) => ({ id: item.id, code: item.code ?? '', name: item.name })),
            cards: builtCards,
            invoiceChecks: reconciled.invoiceChecks,
            unmatched: reconciled.unmatched,
        }
    }
}
