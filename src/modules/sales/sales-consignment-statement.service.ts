import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma, SalesDeliveryStatus, SalesOrderKind, SalesReturnStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { ConsignmentLedgerService, vnDay } from './consignment-ledger.service'
import { type HtmlDecorator, SalesOrderPrintService } from './sales-order-print.service'
import { companyParty, type PrintRenderOptions } from './print-templates/print-common'
import { SalesPrintTemplatesService } from './print-templates/sales-print-templates.service'
import {
    ConsignmentDeliveryRow,
    ConsignmentStatementData,
    renderConsignmentStatementHtml,
} from './templates/consignment-statement.template'

export type ConsignmentStatementQuery = {
    customerPartyId: string
    /** YYYY-MM */
    month: string
    repAName?: string
    repATitle?: string
    repBName?: string
    repBTitle?: string
    /** Mẫu in được chọn ("SYSTEM" = mẫu hệ thống); trống = mẫu đang dùng của khách. */
    templateId?: string
}

/**
 * Bảng kê chi tiết giao nhận hàng kiêm đối chiếu hàng gửi theo tháng của một khách.
 *
 * Phần giao nhận kê MỌI chuyến giao trong tháng: giao đơn lẻ và rút hàng lô (kèm số đơn). Phần đối chiếu
 * hàng gửi chỉ có khi khách có hàng gửi; khách chỉ mua lẻ thì bảng kê chỉ còn phần giao nhận.
 *
 * "Hàng gửi" là phần đơn lô khách đã mua nhưng chưa rút. Trong kỳ:
 * - Mua bán   = đơn lô đã duyệt có ngày đơn trong kỳ − điều chỉnh lô được duyệt trong kỳ.
 * - Giao nhận = lượng thực xuất của lệnh rút lô đã ghi sổ trong kỳ − hàng trả lại trong kỳ.
 * - Tồn đầu   = cùng công thức cho mọi thứ trước kỳ; gửi lại = tồn đầu + mua bán − giao nhận.
 */
@Injectable()
export class SalesConsignmentStatementService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly print: SalesOrderPrintService,
        private readonly ledger: ConsignmentLedgerService,
        private readonly templates: SalesPrintTemplatesService,
    ) {}

    /**
     * Bản in theo mẫu của khách. Đại diện bên A: người nhập lúc in, không nhập thì lấy người phụ trách
     * khách theo cấu hình của mẫu (mặc định: người phụ trách chứng từ).
     */
    private async html(query: ConsignmentStatementQuery, decorate: HtmlDecorator = (_key, html) => html) {
        return decorate(`${query.customerPartyId}:${query.month}`, (await this.document(query)).html())
    }

    /** Dữ liệu + mẫu + HTML (dùng chung cho in và ký số; `html({ signature: true })` có ô ký). */
    async document(query: ConsignmentStatementQuery) {
        const [content, data] = await Promise.all([
            this.templates.resolve('CONSIGNMENT_STATEMENT', query.customerPartyId, query.templateId),
            this.buildData(query),
        ])
        if (!query.repAName?.trim()) {
            const representative = await this.templates.representative(query.customerPartyId, content.representativeSource)
            data.partyA.representativeName = representative.name
            if (!query.repATitle?.trim()) data.partyA.representativeTitle = representative.title
        }
        return { data, content, html: (options: PrintRenderOptions = {}) => renderConsignmentStatementHtml(data, content, options) }
    }

    private period(month: string) {
        const match = /^(\d{4})-(\d{2})$/.exec(month ?? '')
        if (!match) throw new BadRequestException({ code: 'STATEMENT_MONTH_INVALID', message: 'Kỳ phải có dạng YYYY-MM.' })
        const year = Number(match[1])
        const monthNo = Number(match[2])
        if (monthNo < 1 || monthNo > 12) throw new BadRequestException({ code: 'STATEMENT_MONTH_INVALID', message: 'Tháng không hợp lệ.' })
        const from = new Date(Date.UTC(year, monthNo - 1, 1))
        const to = new Date(Date.UTC(year, monthNo, 0))
        return { year, monthNo, from, to, fromKey: from.toISOString().slice(0, 10), toKey: to.toISOString().slice(0, 10) }
    }

    async buildData(query: ConsignmentStatementQuery): Promise<ConsignmentStatementData> {
        const period = this.period(query.month)
        const customer = await this.prisma.party.findUnique({
            where: { id: query.customerPartyId },
            select: { name: true, taxCode: true, billingAddress: true, shippingAddress: true },
        })
        if (!customer) throw new NotFoundException('CUSTOMER_NOT_FOUND')

        const [events, products] = await Promise.all([
            this.ledger.events({ customerPartyId: query.customerPartyId }),
            this.prisma.product.findMany({ where: { status: 'ACTIVE' }, orderBy: { code: 'asc' }, select: { id: true, name: true } }),
        ])

        const summary = new Map(products.map((product) => [product.id, { productName: product.name, opening: 0, purchased: 0, delivered: 0 }]))
        const rowOf = (productId: string, productName = '') => {
            let row = summary.get(productId)
            if (!row) {
                row = { productName, opening: 0, purchased: 0, delivered: 0 }
                summary.set(productId, row)
            }
            return row
        }

        // Mốc trước kỳ dồn vào tồn đầu; trong kỳ vào cột tương ứng; sau kỳ bỏ qua.
        const deliveryRows: ConsignmentDeliveryRow[] = []
        for (const event of events) {
            if (event.day > period.toKey) continue
            const row = rowOf(event.productId, event.productName)
            const balanceDelta = event.side === 'PURCHASED' ? event.qty : -event.qty
            if (event.day < period.fromKey) {
                row.opening += balanceDelta
                continue
            }
            if (event.side === 'PURCHASED') {
                row.purchased += event.qty
                continue
            }
            row.delivered += event.qty
            const trip = event.trip!
            deliveryRows.push({
                date: new Date(`${event.day}T00:00:00.000Z`),
                vehiclePlate: trip.vehiclePlate,
                driverName: trip.isReturn ? `${trip.driverName} (trả lại)`.trim() : trip.driverName,
                warehouseName: trip.warehouseName,
                productName: event.productName,
                qty: event.qty,
                orderNo: trip.orderNo,
            })
        }
        deliveryRows.push(...(await this.otherTrips(query.customerPartyId, period)))
        deliveryRows.sort((left, right) => left.date.getTime() - right.date.getTime() || left.orderNo.localeCompare(right.orderNo))
        const hasConsignment = [...summary.values()].some((row) => row.opening || row.purchased || row.delivered)

        return {
            year: period.year,
            month: period.monthNo,
            periodFrom: period.from,
            periodTo: period.to,
            partyA: {
                ...companyParty(),
                representativeName: query.repAName ?? '',
                representativeTitle: query.repATitle ?? '',
            },
            partyB: {
                name: customer.name,
                address: customer.billingAddress ?? customer.shippingAddress ?? '',
                taxCode: customer.taxCode ?? '',
                representativeName: query.repBName ?? '',
                representativeTitle: query.repBTitle ?? '',
            },
            // Như mẫu giấy: dầu trước, xăng sau, cùng nhóm thì theo tên.
            summary: [...summary.values()]
                .sort((left, right) => {
                    const group = (name: string) => (/^dầu/i.test(name.trim()) ? 0 : 1)
                    return group(left.productName) - group(right.productName) || left.productName.localeCompare(right.productName, 'vi')
                })
                .map((row) => ({
                productName: row.productName,
                openingQty: row.opening,
                purchasedQty: row.purchased,
                deliveredQty: row.delivered,
                closingQty: row.opening + row.purchased - row.delivered,
            })),
            deliveries: deliveryRows,
            hasConsignment,
        }
    }

    /**
     * Chuyến giao ngoài lệnh rút lô (giao đơn lẻ, đơn lô xuất thẳng) đã ghi sổ trong kỳ, trừ hàng trả lại.
     * Ngày chuyến = ngày VN của lúc giao (chưa có thì lúc kho xác nhận), như sổ hàng gửi.
     */
    private async otherTrips(customerPartyId: string, period: { from: Date; to: Date; fromKey: string; toKey: string }): Promise<ConsignmentDeliveryRow[]> {
        // Lọc thô theo khoảng rộng hơn một ngày ở hai đầu, rồi lọc đúng theo ngày VN.
        const window = { gte: new Date(period.from.getTime() - 86_400_000), lt: new Date(period.to.getTime() + 2 * 86_400_000) }
        const when: Prisma.SalesDeliveryWhereInput[] = [
            { deliveredAt: window },
            { deliveredAt: null, confirmedAt: window },
            { deliveredAt: null, confirmedAt: null, updatedAt: window },
        ]
        const inPeriod = (day: string) => day >= period.fromKey && day <= period.toKey
        const [deliveries, returns] = await Promise.all([
            this.prisma.salesDelivery.findMany({
                where: { withdrawalRequestId: null, status: SalesDeliveryStatus.POSTED, salesOrder: { customerPartyId }, OR: when },
                select: {
                    deliveredAt: true,
                    confirmedAt: true,
                    updatedAt: true,
                    vehiclePlate: true,
                    driverName: true,
                    vehicle: { select: { licensePlate: true } },
                    driver: { select: { fullName: true } },
                    warehouse: { select: { name: true } },
                    salesOrder: { select: { orderNo: true } },
                    lines: { orderBy: { lineNo: 'asc' }, select: { actualQty: true, orderLine: { select: { product: { select: { name: true } } } } } },
                },
            }),
            this.prisma.salesReturn.findMany({
                where: {
                    status: SalesReturnStatus.POSTED,
                    delivery: { withdrawalRequestId: null },
                    salesOrder: { customerPartyId },
                    OR: [{ receivedAt: window }, { receivedAt: null, confirmedAt: window }],
                },
                select: {
                    receivedAt: true,
                    confirmedAt: true,
                    warehouse: { select: { name: true } },
                    salesOrder: { select: { orderNo: true } },
                    delivery: { select: { vehiclePlate: true, driverName: true } },
                    lines: { select: { actualQty: true, orderLine: { select: { product: { select: { name: true } } } } } },
                },
            }),
        ])
        const rows: ConsignmentDeliveryRow[] = []
        for (const delivery of deliveries) {
            const day = vnDay(delivery.deliveredAt ?? delivery.confirmedAt ?? delivery.updatedAt)
            if (!inPeriod(day)) continue
            for (const line of delivery.lines) {
                const qty = Number(line.actualQty ?? 0)
                if (!qty) continue
                rows.push({
                    date: new Date(`${day}T00:00:00.000Z`),
                    vehiclePlate: delivery.vehiclePlate ?? delivery.vehicle?.licensePlate ?? '',
                    driverName: delivery.driverName ?? delivery.driver?.fullName ?? '',
                    warehouseName: delivery.warehouse.name,
                    productName: line.orderLine.product.name,
                    qty,
                    orderNo: delivery.salesOrder.orderNo,
                })
            }
        }
        for (const salesReturn of returns) {
            const at = salesReturn.receivedAt ?? salesReturn.confirmedAt
            if (!at || !inPeriod(vnDay(at))) continue
            const day = vnDay(at)
            for (const line of salesReturn.lines) {
                const qty = Number(line.actualQty ?? 0)
                if (!qty) continue
                rows.push({
                    date: new Date(`${day}T00:00:00.000Z`),
                    vehiclePlate: salesReturn.delivery.vehiclePlate ?? '',
                    driverName: `${salesReturn.delivery.driverName ?? ''} (trả lại)`.trim(),
                    warehouseName: salesReturn.warehouse.name,
                    productName: line.orderLine.product.name,
                    qty: -qty,
                    orderNo: salesReturn.salesOrder.orderNo,
                })
            }
        }
        return rows
    }

    /**
     * Khách phải lập bảng kê trong kỳ: có đơn lô (để xét hàng gửi) hoặc có chuyến giao ghi sổ trong kỳ.
     * Còn phải xét số liệu (buildData) mới biết khách lô có thật sự phát sinh không.
     */
    async candidateCustomers(month: string) {
        const period = this.period(month)
        const window = { gte: new Date(period.from.getTime() - 86_400_000), lt: new Date(period.to.getTime() + 2 * 86_400_000) }
        const customer = { select: { id: true, code: true, name: true } }
        const [lot, delivered] = await Promise.all([
            this.prisma.salesOrder.findMany({
                where: { kind: SalesOrderKind.LOT, status: { notIn: ['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'CANCELLED'] } },
                distinct: ['customerPartyId'],
                select: { customer },
            }),
            this.prisma.salesOrder.findMany({
                where: {
                    deliveries: {
                        some: {
                            status: SalesDeliveryStatus.POSTED,
                            OR: [{ deliveredAt: window }, { deliveredAt: null, confirmedAt: window }, { deliveredAt: null, confirmedAt: null, updatedAt: window }],
                        },
                    },
                },
                distinct: ['customerPartyId'],
                select: { customer },
            }),
        ])
        const byId = new Map([...lot, ...delivered].map((row) => [row.customer.id, row.customer]))
        return [...byId.values()]
    }

    /**
     * Bảng kê của mọi khách có phát sinh trong kỳ (giao hàng, hoặc hàng gửi có tồn đầu / mua bán / giao nhận),
     * dùng cho màn chạy bảng kê cuối tháng. Mỗi khách kèm số liệu đầy đủ để xem trước.
     */
    async listForMonth(month: string) {
        const customers = (await this.candidateCustomers(month)).map((customer) => ({ customer }))

        const rows: Array<{
            customer: { id: string; code: string; name: string }
            openingQty: number
            purchasedQty: number
            deliveredQty: number
            closingQty: number
            hasConsignment: boolean
            deliveryCount: number
            summary: ConsignmentStatementData['summary']
            deliveries: ConsignmentStatementData['deliveries']
        }> = []
        for (const { customer } of customers) {
            const data = await this.buildData({ customerPartyId: customer.id, month })
            const sum = (pick: (row: ConsignmentStatementData['summary'][number]) => number) =>
                data.summary.reduce((total, row) => total + pick(row), 0)
            const totals = {
                openingQty: sum((row) => row.openingQty),
                purchasedQty: sum((row) => row.purchasedQty),
                deliveredQty: sum((row) => row.deliveredQty),
                closingQty: sum((row) => row.closingQty),
            }
            if (!data.hasConsignment && !data.deliveries.length) continue
            rows.push({
                customer,
                ...totals,
                hasConsignment: data.hasConsignment,
                deliveryCount: data.deliveries.length,
                summary: data.summary.filter((row) => row.openingQty || row.purchasedQty || row.deliveredQty || row.closingQty),
                deliveries: data.deliveries,
            })
        }
        rows.sort((left, right) => left.customer.name.localeCompare(right.customer.name, 'vi'))
        return { month, rows }
    }

    /** In gộp bảng kê của nhiều khách (mỗi khách một bảng) thành một file PDF. */
    async renderBatchPdf(query: Omit<ConsignmentStatementQuery, 'customerPartyId'> & { customerPartyIds: string[] }, decorate?: HtmlDecorator) {
        if (!query.customerPartyIds.length) {
            throw new BadRequestException({ code: 'STATEMENT_CUSTOMERS_REQUIRED', message: 'Chọn ít nhất một khách để in bảng kê.' })
        }
        const htmls: string[] = []
        for (const customerPartyId of query.customerPartyIds) {
            htmls.push(await this.html({ ...query, customerPartyId }, decorate))
        }
        const buffer = await this.print.renderMergedPdf(htmls)
        return { buffer, fileName: `bang-ke-giao-nhan-${query.month}-${query.customerPartyIds.length}-khach.pdf` }
    }

    async renderPdf(query: ConsignmentStatementQuery, decorate?: HtmlDecorator) {
        const buffer = await this.print.renderMergedPdf([await this.html(query, decorate)])
        return { buffer, fileName: `bang-ke-giao-nhan-${query.month}.pdf` }
    }
}
