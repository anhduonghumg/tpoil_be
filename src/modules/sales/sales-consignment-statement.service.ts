import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { SalesOrderKind } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { ConsignmentLedgerService } from './consignment-ledger.service'
import { SalesOrderPrintService } from './sales-order-print.service'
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
}

/**
 * Bảng kê chi tiết giao nhận hàng kiêm đối chiếu hàng gửi theo tháng của một khách.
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
    ) {}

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
            })
        }
        deliveryRows.sort((left, right) => left.date.getTime() - right.date.getTime())

        // Bên A: pháp nhân bán hàng trên đơn lô của khách; khách chưa có đơn lô thì lấy pháp nhân mặc định.
        const legalEntityId = events.find((event) => event.legalEntityId)?.legalEntityId
        const legalEntity = await this.prisma.legalEntity.findFirst({
            where: legalEntityId ? { id: legalEntityId } : {},
            orderBy: { createdAt: 'asc' },
            select: { party: { select: { name: true, taxCode: true, billingAddress: true, shippingAddress: true } } },
        })
        const seller = legalEntity?.party

        return {
            year: period.year,
            month: period.monthNo,
            periodFrom: period.from,
            periodTo: period.to,
            partyA: {
                name: seller?.name ?? '',
                address: seller?.billingAddress ?? seller?.shippingAddress ?? '',
                taxCode: seller?.taxCode ?? '',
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
        }
    }

    /**
     * Bảng kê của mọi khách có hàng gửi trong kỳ (có tồn đầu, mua bán hoặc giao nhận khác 0),
     * dùng cho màn chạy bảng kê cuối tháng. Mỗi khách kèm số liệu đầy đủ để xem trước.
     */
    async listForMonth(month: string) {
        this.period(month)
        const customers = await this.prisma.salesOrder.findMany({
            where: { kind: SalesOrderKind.LOT, status: { notIn: ['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'CANCELLED'] } },
            distinct: ['customerPartyId'],
            select: { customer: { select: { id: true, code: true, name: true } } },
        })

        const rows: Array<{
            customer: { id: string; code: string; name: string }
            openingQty: number
            purchasedQty: number
            deliveredQty: number
            closingQty: number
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
            if (!totals.openingQty && !totals.purchasedQty && !totals.deliveredQty) continue
            rows.push({
                customer,
                ...totals,
                deliveryCount: data.deliveries.length,
                summary: data.summary.filter((row) => row.openingQty || row.purchasedQty || row.deliveredQty || row.closingQty),
                deliveries: data.deliveries,
            })
        }
        rows.sort((left, right) => left.customer.name.localeCompare(right.customer.name, 'vi'))
        return { month, rows }
    }

    /** In gộp bảng kê của nhiều khách (mỗi khách một bảng) thành một file PDF. */
    async renderBatchPdf(query: Omit<ConsignmentStatementQuery, 'customerPartyId'> & { customerPartyIds: string[] }) {
        if (!query.customerPartyIds.length) {
            throw new BadRequestException({ code: 'STATEMENT_CUSTOMERS_REQUIRED', message: 'Chọn ít nhất một khách để in bảng kê.' })
        }
        const htmls: string[] = []
        for (const customerPartyId of query.customerPartyIds) {
            htmls.push(renderConsignmentStatementHtml(await this.buildData({ ...query, customerPartyId })))
        }
        const buffer = await this.print.renderMergedPdf(htmls)
        return { buffer, fileName: `bang-ke-hang-gui-${query.month}-${query.customerPartyIds.length}-khach.pdf` }
    }

    async renderPdf(query: ConsignmentStatementQuery) {
        const data = await this.buildData(query)
        const buffer = await this.print.renderMergedPdf([renderConsignmentStatementHtml(data)])
        return { buffer, fileName: `bang-ke-hang-gui-${query.month}.pdf` }
    }
}
