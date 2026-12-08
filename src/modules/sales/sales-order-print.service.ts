import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma, SalesLotInvoiceMode, SalesOrderKind } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { companyParty, type PrintRenderOptions } from './print-templates/print-common'
import { PdfRendererService } from 'src/infra/pdf/pdf-renderer.service'
import { SalesPrintTemplatesService } from './print-templates/sales-print-templates.service'
import { ORDER_VARIANT_KIND, renderSalesOrderPrintHtml } from './templates/sales-order-print.template'
import { SalesOrderPrintData, SalesOrderPrintVariant } from './templates/sales-order-print.types'

/** Chặn trên để một lần bấm nhầm không dựng hàng nghìn trang. */
export const PRINT_BATCH_LIMIT = 300

@Injectable()
export class SalesOrderPrintService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly templates: SalesPrintTemplatesService,
        private readonly pdf: PdfRendererService,
    ) {}

    private decimal(value: Prisma.Decimal | null | undefined) {
        return new Prisma.Decimal(value ?? 0)
    }

    /**
     * Mẫu in do loại đơn quyết định: đơn lô tách theo cách xuất hóa đơn, đơn lẻ tách theo có thu
     * cước vận chuyển hay không.
     */
    private variantOf(order: {
        kind: SalesOrderKind
        lotInvoiceMode: SalesLotInvoiceMode | null
        hasTransportFee: boolean
    }): SalesOrderPrintVariant {
        if (order.kind !== SalesOrderKind.LOT) return order.hasTransportFee ? 'RETAIL_FREIGHT' : 'RETAIL'
        return order.lotInvoiceMode === SalesLotInvoiceMode.ON_WITHDRAWAL ? 'LOT_BY_PROGRESS' : 'LOT'
    }

    async buildPrintData(salesOrderId: string, db: Prisma.TransactionClient = this.prisma): Promise<SalesOrderPrintData> {
        const order = await db.salesOrder.findUnique({
            where: { id: salesOrderId },
            include: {
                customer: {
                    select: { name: true, taxCode: true, billingAddress: true, shippingAddress: true },
                },
                legalEntity: { select: { party: { select: { name: true } } } },
                lines: {
                    orderBy: { lineNo: 'asc' },
                    include: {
                        product: { select: { name: true, uom: true } },
                        issueWarehouse: { select: { name: true, address: true, area: { select: { name: true } } } },
                        receivingWarehouse: { select: { name: true, address: true, area: { select: { name: true } } } },
                        receivingWarehouseArea: { select: { name: true } },
                    },
                },
                paymentPlans: { orderBy: [{ dueDate: 'asc' }, { sortOrder: 'asc' }] },
            },
        })
        if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND')

        let totalAmount = new Prisma.Decimal(0)
        const lines = order.lines.map((line, index) => {
            const qty = this.decimal(line.orderedActualQty)
            const unitPrice = this.decimal(line.unitPrice)
            const discountPerUnit = this.decimal(line.discountAmount)
            const transportFeePerUnit = this.decimal(line.transportFeeUnitPrice)
            // Đúng như đơn giấy: thành tiền = SL × (giá bán − CK chốt). CPVC chỉ ghi nhận
            // chuyến xe, không cộng vào tiền — CK chốt đã là chiết khấu cuối cùng.
            const lineTotal = qty.mul(unitPrice.minus(discountPerUnit))
            totalAmount = totalAmount.plus(lineTotal)
            return {
                index: index + 1,
                productName: line.product.name,
                qty: qty.toNumber(),
                unitPrice: unitPrice.toNumber(),
                discountPerUnit: discountPerUnit.toNumber(),
                transportFeePerUnit: transportFeePerUnit.toNumber(),
                lineTotal: lineTotal.toNumber(),
                vehiclePlate: line.vehiclePlate ?? '',
                driverName: line.driverName ?? '',
                // Đơn lô có thể chỉ chọn khu vực nhận, chưa chọn kho cụ thể.
                warehouseName: line.issueWarehouse?.name ?? line.receivingWarehouse?.name ?? line.receivingWarehouseArea?.name ?? '',
            }
        })

        const paymentPlans = order.paymentPlans.map((plan) => ({
            dueDate: plan.dueDate,
            percent: plan.percent?.toNumber() ?? null,
            amount: plan.amount?.toNumber() ?? totalAmount.mul(plan.percent ?? 0).div(100).toNumber(),
        }))

        const variant = this.variantOf(order)
        // Chỉ đơn có cước mới in hai dòng này; đơn khác để trống để dữ liệu ký số không đổi.
        const unique = (values: string[]) => [...new Set(values.map((value) => value.trim()).filter(Boolean))].join(', ')
        const freight =
            variant === 'RETAIL_FREIGHT'
                ? {
                      deliveryLocation: unique(
                          order.lines.map((line) => {
                              const warehouse = line.issueWarehouse ?? line.receivingWarehouse
                              return provinceOf(warehouse?.address, warehouse?.area?.name ?? line.receivingWarehouseArea?.name)
                          }),
                      ),
                      driverNames: unique(order.lines.map((line) => line.driverName ?? '')),
                  }
                : {}

        return {
            variant,
            orderNo: order.orderNo,
            orderDate: order.orderDate,
            buyerName: order.customer.name,
            buyerTaxCode: order.customer.taxCode ?? '',
            buyerAddress: order.customer.billingAddress ?? order.customer.shippingAddress ?? '',
            sellerName: order.legalEntity.party.name,
            uomText: order.lines[0]?.product.uom ?? 'lít',
            paymentMethodText: 'Chuyển khoản',
            paymentTermType: order.paymentTermType,
            receiveDateText: this.receiveDateText(order.orderDate),
            totalAmount: totalAmount.toNumber(),
            ...freight,
            lines,
            paymentPlans,
        }
    }

    /** HTML bản in đơn theo mẫu đang dùng của khách (hoặc mẫu được chọn). */
    async orderHtml(
        salesOrderId: string,
        data?: SalesOrderPrintData,
        templateId?: string | null,
        options: PrintRenderOptions = {},
    ) {
        const printData = data ?? (await this.buildPrintData(salesOrderId))
        const order = await this.prisma.salesOrder.findUnique({ where: { id: salesOrderId }, select: { customerPartyId: true } })
        const content = await this.templates.resolve(ORDER_VARIANT_KIND[printData.variant], order?.customerPartyId, templateId)
        // Tên bên bán đổi lúc in, không đổi trong printData: printData nằm trong mã băm của đơn đã ký số.
        return renderSalesOrderPrintHtml({ ...printData, sellerName: companyParty().name }, content, options)
    }

    /**
     * Đơn để ký số: dữ liệu in + câu chữ mẫu (cả hai nằm trong mã băm) và HTML có ô ký.
     * `db` cho phép đọc trong transaction lúc lưu bản ký (đối chiếu nội dung chưa đổi).
     */
    async signableOrder(salesOrderId: string, templateId?: string | null, db: Prisma.TransactionClient = this.prisma) {
        const printData = await this.buildPrintData(salesOrderId, db)
        const order = await db.salesOrder.findUnique({ where: { id: salesOrderId }, select: { customerPartyId: true } })
        const content = await this.templates.resolve(ORDER_VARIANT_KIND[printData.variant], order?.customerPartyId, templateId)
        const html = () => renderSalesOrderPrintHtml({ ...printData, sellerName: companyParty().name }, content, { signature: true })
        return { printData, content, html }
    }

    /** Giữ nguyên dạng cũ: dữ liệu này nằm trong mã băm của đơn đã ký số. Bản in tự ghi ngày bằng chữ. */
    private receiveDateText(orderDate: Date) {
        const dd = String(orderDate.getDate()).padStart(2, '0')
        const mm = String(orderDate.getMonth() + 1).padStart(2, '0')
        return `Ngày ${dd}-${mm}-${orderDate.getFullYear()}`
    }

    /** Dựng PDF cho mọi mẫu in bán hàng (đơn, bảng kê, biên bản); xếp hàng và gộp trang ở PdfRendererService. */
    renderMergedPdf(htmls: string[]): Promise<Buffer> {
        return this.pdf.render(htmls, { combine: true })
    }

    /** Các đơn theo đúng thứ tự truyền vào; mỗi đơn dùng mẫu của loại đơn đó. */
    /** `decorate`: chèn dấu để đóng mã QR bản in giấy (Theo dõi chứng từ), theo id đơn. */
    async renderOrdersPdf(ids: string[], templateId?: string | null, decorate: HtmlDecorator = keep): Promise<Buffer> {
        const htmls: string[] = []
        for (const id of ids) htmls.push(decorate(id, await this.orderHtml(id, undefined, templateId)))
        return this.renderMergedPdf(htmls)
    }

    async renderPdf(salesOrderId: string, templateId?: string | null, decorate: HtmlDecorator = keep): Promise<{ buffer: Buffer; orderNo: string }> {
        const data = await this.buildPrintData(salesOrderId)
        const buffer = await this.renderMergedPdf([decorate(salesOrderId, await this.orderHtml(salesOrderId, data, templateId))])
        return { buffer, orderNo: data.orderNo }
    }

    /**
     * In hàng loạt: theo danh sách đơn đã chọn, hoặc theo khách + khoảng ngày.
     * Sắp theo ngày rồi số đơn để tập in ra đúng thứ tự sổ sách.
     */
    async renderBatchPdf(filter: BatchPrintFilter): Promise<{ buffer: Buffer; count: number }> {
        const ids = await this.batchOrderIds(filter)
        return { buffer: await this.renderOrdersPdf(ids, filter.templateId), count: ids.length }
    }

    /** Các đơn của một lệnh in hàng loạt, theo thứ tự in (để ghi lần in trước khi dựng PDF). */
    async batchOrderIds(filter: BatchPrintFilter): Promise<string[]> {
        const hasIds = !!filter.ids?.length
        const hasFilter = !!(filter.customerPartyId || filter.dateFrom || filter.dateTo)
        if (!hasIds && !hasFilter) {
            throw new BadRequestException({
                code: 'PRINT_BATCH_FILTER_REQUIRED',
                message: 'Phải chọn đơn cần in, hoặc lọc theo khách hàng và khoảng ngày.',
            })
        }

        const where: Prisma.SalesOrderWhereInput = {
            ...(hasIds ? { id: { in: filter.ids } } : {}),
            customerPartyId: filter.customerPartyId ?? undefined,
            kind: filter.kind ?? undefined,
            ...(filter.dateFrom || filter.dateTo
                ? {
                      orderDate: {
                          gte: filter.dateFrom ? new Date(filter.dateFrom) : undefined,
                          lte: filter.dateTo ? new Date(filter.dateTo) : undefined,
                      },
                  }
                : {}),
        }
        // Báo rõ thay vì cắt im lặng: in thiếu mà tưởng đủ là sai sổ sách.
        const matched = await this.prisma.salesOrder.count({ where })
        if (matched > PRINT_BATCH_LIMIT) {
            throw new BadRequestException({
                code: 'PRINT_BATCH_TOO_LARGE',
                message: `Có ${matched} đơn khớp điều kiện, mỗi lần in tối đa ${PRINT_BATCH_LIMIT} đơn. Hãy chọn khoảng ngày ngắn hơn hoặc lọc theo khách.`,
            })
        }

        const orders = await this.prisma.salesOrder.findMany({
            where,
            orderBy: [{ orderDate: 'asc' }, { orderNo: 'asc' }],
            select: { id: true },
        })
        if (!orders.length) {
            throw new BadRequestException({
                code: 'PRINT_BATCH_EMPTY',
                message: 'Không có đơn nào khớp điều kiện in.',
            })
        }
        return orders.map((order) => order.id)
    }
}

/** Sửa HTML một chứng từ trước khi dựng PDF, theo định danh (id đơn, "<khách>:<tháng>"). */
export type HtmlDecorator = (sourceKey: string, html: string) => string
const keep: HtmlDecorator = (_key, html) => html

type BatchPrintFilter = {
    ids?: string[]
    customerPartyId?: string
    dateFrom?: string
    dateTo?: string
    kind?: SalesOrderKind
    templateId?: string
}

/**
 * Tỉnh/thành của kho từ địa chỉ ("…, Phường Đông Hải, TP Hải Phòng, Việt Nam" → "Hải Phòng").
 * Địa chỉ không ghi rõ tỉnh thì lấy khu vực của kho, rồi mới tới phần cuối địa chỉ.
 */
export function provinceOf(address?: string | null, areaName?: string | null) {
    const parts = (address ?? '')
        .split(',')
        .map((part) => part.trim().replace(/\.$/, ''))
        .filter((part) => part && !/^vi[eệ]t\s*nam$/i.test(part))
    for (let index = parts.length - 1; index >= 0; index -= 1) {
        const match = /^(tỉnh|thành phố|tp\.?)\s+(.+)$/i.exec(parts[index])
        if (match) return match[2].trim()
    }
    return areaName?.trim() || parts[parts.length - 1] || ''
}
