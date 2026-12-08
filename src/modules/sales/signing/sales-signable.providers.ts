import { BadRequestException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { plainToInstance } from 'class-transformer'
import { IsOptional, IsString, IsUUID, Matches, validate } from 'class-validator'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { DocumentSigningService, SignableDocument, SignableProvider } from 'src/modules/document-signing/document-signing.service'
import { sha256 } from 'src/modules/document-signing/pdf-signature-check'
import { SalesOrderPrintService } from '../sales-order-print.service'
import { SalesConsignmentStatementService } from '../sales-consignment-statement.service'
import { SalesDocumentsPrintService } from '../print-templates/sales-documents-print.service'
import {
    DebtReconciliationPrintQueryDto,
    LotDeliveryPrintQueryDto,
    OrderListPrintQueryDto,
    RepresentativeOverrideDto,
} from '../print-templates/dto/sales-documents-print.dto'
import { SALES_PRINT_DEFINITIONS } from '../print-templates/sales-print-template.definitions'
import { ORDER_VARIANT_KIND } from '../templates/sales-order-print.template'

const DAY = /^\d{4}-\d{2}-\d{2}$/

export class SignOrderParamsDto {
    @IsUUID() orderId!: string
    @IsOptional() @IsString() templateId?: string
}

export class SignOrderListParamsDto extends OrderListPrintQueryDto {
    /** Ngày lập ghi trên bảng kê — chốt lúc tạo bản chờ ký để nội dung không đổi theo ngày ký. */
    @IsOptional() @Matches(DAY) documentDate?: string
}

export class SignConsignmentParamsDto extends RepresentativeOverrideDto {
    @IsUUID() customerPartyId!: string
    @Matches(/^\d{4}-\d{2}$/) month!: string
}

/** Đơn chưa duyệt / bị từ chối / đã hủy thì không ký. */
const NON_SIGNABLE = new Set(['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'CANCELLED'])

const compact = (day: string) => day.replace(/-/g, '')

/**
 * Bản sao trên Drive: BAN HANG / <mã khách> / <loại chứng từ> / <năm> / <tháng> / file — năm, tháng theo ngày của
 * chứng từ (ngày đơn, cuối kỳ bảng kê, ngày hóa đơn), không theo ngày ký.
 */
function salesFolder(customerCode: string, kind: string, date: Date | string | null) {
    const d = date ? new Date(date) : new Date()
    return ['BAN HANG', customerCode, kind, String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0')]
}
const viDay = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`
const hashOf = (...parts: unknown[]) => sha256(JSON.stringify(parts))

async function parse<T extends object>(cls: new () => T, params: Record<string, unknown>): Promise<T> {
    const value = plainToInstance(cls, params)
    const errors = await validate(value, { whitelist: true })
    if (errors.length) {
        throw new BadRequestException({
            code: 'SIGNING_PARAMS_INVALID',
            message: `Tham số chứng từ không hợp lệ: ${errors.map((e) => e.property).join(', ')}.`,
        })
    }
    return value
}

/**
 * Các loại chứng từ bán hàng ký số được. Mỗi loại dựng lại đúng bản in (cùng dữ liệu, cùng mẫu) nhưng
 * có ô ký; mã băm = dữ liệu + câu chữ mẫu, nên sửa đơn hay sửa mẫu đều làm bản ký cũ thành "khác nội dung".
 * Bản sao Drive: BAN HANG / <mã khách> / <loại> / <năm> / <tháng> / (xem salesFolder).
 */
@Injectable()
export class SalesSignableProviders implements OnModuleInit {
    constructor(
        private readonly prisma: PrismaService,
        private readonly signing: DocumentSigningService,
        private readonly print: SalesOrderPrintService,
        private readonly documents: SalesDocumentsPrintService,
        private readonly consignment: SalesConsignmentStatementService,
    ) {}

    onModuleInit() {
        for (const provider of [this.order(), this.orderList(), this.consignmentStatement(), this.debtReconciliation(), this.lotDelivery()]) {
            this.signing.register(provider)
        }
    }

    private async customerCode(customerPartyId: string) {
        const party = await this.prisma.party.findUnique({ where: { id: customerPartyId }, select: { code: true } })
        if (!party) throw new NotFoundException({ code: 'CUSTOMER_NOT_FOUND', message: 'Không thấy khách hàng.' })
        return party.code
    }

    private pdf(html: () => string) {
        return () => this.print.renderMergedPdf([html()])
    }

    private order(): SignableProvider {
        const build = async (params: Record<string, unknown>, db: Prisma.TransactionClient = this.prisma) => {
            const p = await parse(SignOrderParamsDto, params)
            const order = await db.salesOrder.findUnique({
                where: { id: p.orderId },
                select: { status: true, orderNo: true, orderDate: true, customerPartyId: true, customer: { select: { code: true } } },
            })
            if (!order) throw new NotFoundException({ code: 'SALES_ORDER_NOT_FOUND', message: 'Không thấy đơn.' })
            const built = await this.print.signableOrder(p.orderId, p.templateId, db)
            return { p, order, built, hash: hashOf(built.printData, built.content), contentHash: hashOf(built.printData) }
        }
        return {
            type: 'SALES_ORDER',
            label: 'Đơn đặt hàng',
            resolve: async (params): Promise<SignableDocument> => {
                const { p, order, built, hash, contentHash } = await build(params)
                const label = SALES_PRINT_DEFINITIONS[ORDER_VARIANT_KIND[built.printData.variant]].label
                return {
                    sourceKey: p.orderId,
                    title: `${label} ${order.orderNo}`,
                    documentNo: order.orderNo,
                    customerPartyId: order.customerPartyId,
                    documentDate: order.orderDate,
                    hash,
                    contentHash,
                    blocked: NON_SIGNABLE.has(order.status) ? 'Đơn chưa duyệt, bị từ chối hoặc đã hủy.' : undefined,
                    storage: { folder: salesFolder(order.customer.code, 'DON HANG', order.orderDate), baseName: order.orderNo },
                    render: this.pdf(built.html),
                }
            },
            // Lúc lưu bản ký: khóa đơn rồi tính lại, để không lưu bản ký của nội dung vừa bị sửa.
            currentHash: async (tx, params) => {
                await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${String(params.orderId)}::uuid FOR UPDATE`
                return (await build(params, tx)).hash
            },
        }
    }

    private orderList(): SignableProvider {
        return {
            type: 'ORDER_LIST',
            label: 'Bảng kê đơn đặt hàng',
            resolve: async (params) => {
                // Bảng kê ký số chỉ gồm đơn đã duyệt.
                const p = await parse(SignOrderListParamsDto, { ...params, includeUnapproved: false })
                const [doc, code] = await Promise.all([this.documents.orderListDocument(p), this.customerCode(p.customerPartyId)])
                const documentNo = `BKDH_${compact(p.dateFrom)}-${compact(p.dateTo)}`
                return {
                    sourceKey: `${p.customerPartyId}:${p.dateFrom}:${p.dateTo}:${[...p.kinds].sort().join(',')}`,
                    title: `Bảng kê đơn đặt hàng ${viDay(p.dateFrom)} – ${viDay(p.dateTo)}`,
                    documentNo,
                    customerPartyId: p.customerPartyId,
                    documentDate: new Date(`${p.dateTo}T00:00:00Z`),
                    hash: hashOf(doc.data, doc.content),
                    storage: { folder: salesFolder(code, 'BANG KE DON HANG', `${p.dateTo}T00:00:00Z`), baseName: documentNo },
                    render: this.pdf(() => doc.html({ signature: true })),
                }
            },
        }
    }

    private consignmentStatement(): SignableProvider {
        return {
            type: 'CONSIGNMENT_STATEMENT',
            label: 'Bảng kê giao nhận kiêm đối chiếu hàng gửi',
            resolve: async (params) => {
                const p = await parse(SignConsignmentParamsDto, params)
                const [doc, code] = await Promise.all([this.consignment.document(p), this.customerCode(p.customerPartyId)])
                const documentNo = `BKGN_${p.month}`
                return {
                    sourceKey: `${p.customerPartyId}:${p.month}`,
                    title: `Bảng kê giao nhận tháng ${p.month.slice(5)}/${p.month.slice(0, 4)}`,
                    documentNo,
                    customerPartyId: p.customerPartyId,
                    // Cuối tháng của bảng kê.
                    documentDate: new Date(Date.UTC(Number(p.month.slice(0, 4)), Number(p.month.slice(5, 7)), 0)),
                    hash: hashOf(doc.data, doc.content),
                    // Số liệu bảng kê; bỏ phần đại diện (đổi người phụ trách không làm bảng kê "khác nội dung").
                    contentHash: hashOf(doc.data.summary, doc.data.deliveries, doc.data.hasConsignment, doc.data.partyB.name, doc.data.partyB.taxCode),
                    storage: { folder: salesFolder(code, 'BANG KE GIAO NHAN', `${p.month}-01T00:00:00Z`), baseName: documentNo },
                    render: this.pdf(() => doc.html({ signature: true })),
                }
            },
        }
    }

    private debtReconciliation(): SignableProvider {
        return {
            type: 'DEBT_RECONCILIATION',
            label: 'Biên bản đối chiếu công nợ',
            resolve: async (params) => {
                const p = await parse(DebtReconciliationPrintQueryDto, params)
                const [doc, code] = await Promise.all([this.documents.debtReconciliationDocument(p), this.customerCode(p.customerPartyId)])
                const documentNo = `DCCN_${compact(p.dateFrom)}-${compact(p.dateTo)}`
                return {
                    sourceKey: `${p.customerPartyId}:${p.dateFrom}:${p.dateTo}`,
                    title: `Biên bản đối chiếu công nợ ${viDay(p.dateFrom)} – ${viDay(p.dateTo)}`,
                    documentNo,
                    customerPartyId: p.customerPartyId,
                    documentDate: new Date(`${p.dateTo}T00:00:00Z`),
                    hash: hashOf(doc.data, doc.content),
                    storage: { folder: salesFolder(code, 'DOI CHIEU CONG NO', `${p.dateTo}T00:00:00Z`), baseName: documentNo },
                    render: this.pdf(() => doc.html({ signature: true })),
                }
            },
        }
    }

    private lotDelivery(): SignableProvider {
        return {
            type: 'LOT_DELIVERY_LIST',
            label: 'Bảng kê chi tiết giao nhận hàng (lô)',
            resolve: async (params) => {
                const p = await parse(LotDeliveryPrintQueryDto, params)
                const doc = await this.documents.lotDeliveryDocument(p)
                const code = await this.customerCode(doc.customerPartyId)
                const documentNo = `BKGN_${doc.invoiceNo}`
                return {
                    sourceKey: p.invoiceId,
                    title: `Bảng kê giao nhận hàng (lô) — HĐ ${doc.invoiceNo}`,
                    documentNo,
                    customerPartyId: doc.customerPartyId,
                    documentDate: doc.invoiceDate ? new Date(doc.invoiceDate) : null,
                    hash: hashOf(doc.data, doc.content),
                    storage: { folder: salesFolder(code, 'BANG KE GIAO NHAN LO', doc.invoiceDate ?? null), baseName: documentNo },
                    render: this.pdf(() => doc.html({ signature: true })),
                }
            },
        }
    }
}
