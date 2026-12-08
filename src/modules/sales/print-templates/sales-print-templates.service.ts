import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { renderConsignmentStatementHtml } from '../templates/consignment-statement.template'
import { renderDebtReconciliationHtml } from '../templates/debt-reconciliation.template'
import { renderLotDeliveryListHtml } from '../templates/lot-delivery-list.template'
import { renderOrderListHtml } from '../templates/order-list.template'
import { renderSalesOrderPrintHtml } from '../templates/sales-order-print.template'
import type { SalesOrderPrintVariant } from '../templates/sales-order-print.types'
import type { ListSalesPrintTemplatesQueryDto, SalesPrintContentDto, UpsertSalesPrintTemplateDto } from './dto/sales-print-template.dto'
import { companyParty, type PrintParty } from './print-common'
import {
    REPRESENTATIVE_LABELS,
    REPRESENTATIVE_SOURCES,
    SALES_PRINT_DEFINITIONS,
    SALES_PRINT_KINDS,
    type RepresentativeSource,
    type SalesPrintContent,
    type SalesPrintKind,
} from './sales-print-template.definitions'

const SELECT = {
    id: true,
    kind: true,
    customerPartyId: true,
    customerParty: { select: { id: true, code: true, name: true } },
    name: true,
    isDefault: true,
    active: true,
    title: true,
    subtitle: true,
    bases: true,
    intro: true,
    clauses: true,
    signLeft: true,
    signRight: true,
    companySignSide: true,
    representativeSource: true,
    note: true,
    updatedAt: true,
} satisfies Prisma.SalesPrintTemplateSelect

type TemplateRow = Prisma.SalesPrintTemplateGetPayload<{ select: typeof SELECT }>

/** Mã giả của mẫu viết sẵn trong hệ thống (khi chưa ai tạo mẫu trong danh mục). */
export const SYSTEM_TEMPLATE_ID = 'SYSTEM'

const OWNER_RELATION: Record<Exclude<RepresentativeSource, 'NONE'>, 'salesOwnerEmp' | 'accountingOwnerEmp' | 'documentOwnerEmp' | 'legalOwnerEmp'> = {
    SALES_OWNER: 'salesOwnerEmp',
    ACCOUNTING_OWNER: 'accountingOwnerEmp',
    DOCUMENT_OWNER: 'documentOwnerEmp',
    LEGAL_OWNER: 'legalOwnerEmp',
}

const strings = (value: Prisma.JsonValue) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

/** Mẫu in chứng từ bán hàng: danh mục mẫu, chọn mẫu khi in, người đại diện, xem trước. */
@Injectable()
export class SalesPrintTemplatesService {
    constructor(private readonly prisma: PrismaService) {}

    meta() {
        return {
            kinds: SALES_PRINT_KINDS.map((kind) => {
                const definition = SALES_PRINT_DEFINITIONS[kind]
                return {
                    kind,
                    label: definition.label,
                    description: definition.description,
                    sections: definition.sections,
                    placeholders: Object.entries(definition.placeholders).map(([key, label]) => ({ key, label })),
                    defaults: definition.defaults,
                }
            }),
            representativeSources: REPRESENTATIVE_SOURCES.map((value) => ({ value, label: REPRESENTATIVE_LABELS[value] })),
        }
    }

    async list(query: ListSalesPrintTemplatesQueryDto) {
        const keyword = query.keyword?.trim()
        const items = await this.prisma.salesPrintTemplate.findMany({
            where: {
                kind: query.kind ?? undefined,
                customerPartyId: query.customerPartyId ?? undefined,
                ...(keyword
                    ? {
                          OR: [
                              { name: { contains: keyword, mode: 'insensitive' } },
                              { title: { contains: keyword, mode: 'insensitive' } },
                              { customerParty: { name: { contains: keyword, mode: 'insensitive' } } },
                              { customerParty: { code: { contains: keyword, mode: 'insensitive' } } },
                          ],
                      }
                    : {}),
            },
            select: SELECT,
            orderBy: [{ kind: 'asc' }, { customerPartyId: { sort: 'asc', nulls: 'first' } }, { isDefault: 'desc' }, { name: 'asc' }],
        })
        return { items: items.map((row) => this.shape(row)) }
    }

    async get(id: string) {
        const row = await this.prisma.salesPrintTemplate.findUnique({ where: { id }, select: SELECT })
        if (!row) throw new NotFoundException('SALES_PRINT_TEMPLATE_NOT_FOUND')
        return this.shape(row)
    }

    private shape(row: TemplateRow) {
        return {
            ...row,
            kind: row.kind as SalesPrintKind,
            bases: strings(row.bases),
            intro: strings(row.intro),
            clauses: strings(row.clauses),
            representativeSource: (REPRESENTATIVE_SOURCES as readonly string[]).includes(row.representativeSource)
                ? (row.representativeSource as RepresentativeSource)
                : 'NONE',
            companySignSide: row.companySignSide === 'RIGHT' ? ('RIGHT' as const) : ('LEFT' as const),
        }
    }

    private content(dto: SalesPrintContentDto): SalesPrintContent {
        // Giữ khoảng trắng đầu dòng: 3 dấu cách đầu dòng là cột trái để trống (ô đánh dấu xếp thẳng hàng).
        const lines = (items: string[]) => items.map((line) => line.trimEnd()).filter((line) => line.trim())
        return {
            title: dto.title.trim(),
            subtitle: dto.subtitle?.trim() || null,
            bases: lines(dto.bases),
            intro: lines(dto.intro),
            clauses: lines(dto.clauses),
            signLeft: dto.signLeft.trim(),
            signRight: dto.signRight.trim(),
            companySignSide: dto.companySignSide ?? 'LEFT',
            representativeSource: dto.representativeSource ?? 'NONE',
        }
    }

    private data(dto: UpsertSalesPrintTemplateDto) {
        const content = this.content(dto)
        if (!content.title) throw new BadRequestException({ code: 'SALES_PRINT_TEMPLATE_TITLE_REQUIRED', message: 'Nhập tiêu đề mẫu.' })
        return {
            kind: dto.kind,
            customerPartyId: dto.customerPartyId ?? null,
            name: dto.name.trim(),
            isDefault: dto.isDefault ?? true,
            active: dto.active ?? true,
            ...content,
            bases: content.bases as Prisma.InputJsonValue,
            intro: content.intro as Prisma.InputJsonValue,
            clauses: content.clauses as Prisma.InputJsonValue,
            note: dto.note?.trim() || null,
        }
    }

    /** Mỗi loại mẫu + khách (hoặc mẫu chung) chỉ một mẫu mặc định. */
    private async clearOtherDefaults(tx: Prisma.TransactionClient, row: TemplateRow) {
        if (!row.isDefault) return
        await tx.salesPrintTemplate.updateMany({
            where: { id: { not: row.id }, kind: row.kind, customerPartyId: row.customerPartyId, isDefault: true },
            data: { isDefault: false },
        })
    }

    async create(dto: UpsertSalesPrintTemplateDto) {
        return this.prisma.$transaction(async (tx) => {
            const row = await tx.salesPrintTemplate.create({ data: this.data(dto), select: SELECT })
            await this.clearOtherDefaults(tx, row)
            return this.shape(row)
        })
    }

    async update(id: string, dto: UpsertSalesPrintTemplateDto) {
        await this.get(id)
        return this.prisma.$transaction(async (tx) => {
            const row = await tx.salesPrintTemplate.update({ where: { id }, data: this.data(dto), select: SELECT })
            await this.clearOtherDefaults(tx, row)
            return this.shape(row)
        })
    }

    async remove(id: string) {
        await this.get(id)
        await this.prisma.salesPrintTemplate.delete({ where: { id } })
        return { ok: true }
    }

    /**
     * Các mẫu in được cho một loại chứng từ của khách, mẫu sẽ dùng đứng đầu:
     * mẫu mặc định riêng của khách → mẫu mặc định chung → mẫu hệ thống → các mẫu phụ (chỉ dùng khi tự chọn).
     */
    async options(kind: SalesPrintKind, customerPartyId?: string | null) {
        const rows = await this.prisma.salesPrintTemplate.findMany({
            where: { kind, active: true, OR: [{ customerPartyId: null }, ...(customerPartyId ? [{ customerPartyId }] : [])] },
            select: SELECT,
            orderBy: [{ updatedAt: 'desc' }],
        })
        const rank = (row: TemplateRow) => (row.customerPartyId ? 0 : 1)
        const items = rows.sort((left, right) => rank(left) - rank(right)).map((row) => this.shape(row))
        const system = { id: SYSTEM_TEMPLATE_ID, name: 'Mẫu hệ thống', customerParty: null, isDefault: false, ...SALES_PRINT_DEFINITIONS[kind].defaults }
        return [...items.filter((row) => row.isDefault), system, ...items.filter((row) => !row.isDefault)]
    }

    /** Câu chữ dùng để in: mẫu được chọn, hoặc mẫu xếp đầu theo `options`. */
    async resolve(kind: SalesPrintKind, customerPartyId?: string | null, templateId?: string | null): Promise<SalesPrintContent> {
        if (templateId === SYSTEM_TEMPLATE_ID) return SALES_PRINT_DEFINITIONS[kind].defaults
        if (templateId) {
            const row = await this.get(templateId)
            if (row.kind !== kind) throw new BadRequestException({ code: 'SALES_PRINT_TEMPLATE_KIND_MISMATCH', message: 'Mẫu đã chọn không dùng cho chứng từ này.' })
            return this.toContent(row)
        }
        const [first] = await this.options(kind, customerPartyId)
        return this.toContent(first)
    }

    private toContent(row: SalesPrintContent): SalesPrintContent {
        return {
            title: row.title,
            subtitle: row.subtitle ?? null,
            bases: row.bases,
            intro: row.intro,
            clauses: row.clauses,
            signLeft: row.signLeft,
            signRight: row.signRight,
            companySignSide: row.companySignSide,
            representativeSource: row.representativeSource,
        }
    }

    /**
     * Người đại diện bên mình theo người phụ trách khách (kinh doanh / kế toán / chứng từ / pháp chế).
     * Chưa gán người phụ trách thì để trống — bản in hiện dòng chấm để ký tay.
     */
    async representative(customerPartyId: string, source: RepresentativeSource) {
        if (source === 'NONE') return { name: '', title: '' }
        const relation = OWNER_RELATION[source]
        const party = await this.prisma.party.findUnique({
            where: { id: customerPartyId },
            select: { [relation]: { select: { fullName: true, title: true, gender: true } } },
        })
        const employee = (party as Record<string, { fullName: string | null; title: string | null; gender: string | null } | null> | null)?.[relation]
        if (!employee?.fullName?.trim()) return { name: '', title: '' }
        const prefix = employee.gender === 'female' ? 'Bà' : employee.gender === 'male' ? 'Ông' : 'Ông/Bà'
        return { name: `${prefix} ${employee.fullName.trim()}`, title: employee.title?.trim() ?? '' }
    }

    /** Xem trước câu chữ đang sửa với số liệu mẫu (chưa lưu). */
    preview(kind: SalesPrintKind, dto: SalesPrintContentDto) {
        return { html: renderSample(kind, this.content(dto)) }
    }
}

const SAMPLE_SELLER: PrintParty = {
    ...companyParty(),
    representativeName: 'Ông Nguyễn Văn A',
    representativeTitle: 'Trưởng phòng',
}
const SAMPLE_BUYER: PrintParty = {
    name: 'CÔNG TY TNHH KHÁCH HÀNG MẪU',
    address: 'Số 1, Phường Mẫu, Tỉnh Mẫu, Việt Nam',
    taxCode: '0100000000',
    representativeName: '',
    representativeTitle: '',
}
const SAMPLE_DATE = new Date(Date.UTC(2026, 8, 30))
const SAMPLE_FROM = new Date(Date.UTC(2026, 8, 1))

function sampleOrder(variant: SalesOrderPrintVariant) {
    const lot = variant === 'LOT' || variant === 'LOT_BY_PROGRESS'
    const lines = (lot ? [{ productName: 'Xăng E10 RON95-III', qty: 50000, unitPrice: 22330, discountPerUnit: 250 }] : [
        { productName: 'Dầu Diezen 0.05S', qty: 14245, unitPrice: 30490, discountPerUnit: 2700, vehiclePlate: '88K-4399', driverName: 'Phùng Văn Phương' },
        { productName: 'Xăng E10 RON95-III', qty: 10786, unitPrice: 27080, discountPerUnit: 1400, vehiclePlate: '88K-4399', driverName: 'Phùng Văn Phương' },
    ]).map((line, index) => ({
        index: index + 1,
        vehiclePlate: '',
        driverName: '',
        ...line,
        transportFeePerUnit: 0,
        lineTotal: line.qty * (line.unitPrice - line.discountPerUnit),
        warehouseName: 'Kho Hải Linh HP',
    }))
    return {
        variant,
        orderNo: 'B260900001MAU',
        orderDate: SAMPLE_DATE,
        buyerName: SAMPLE_BUYER.name,
        buyerTaxCode: SAMPLE_BUYER.taxCode,
        buyerAddress: SAMPLE_BUYER.address,
        sellerName: SAMPLE_SELLER.name,
        uomText: 'lít',
        paymentMethodText: 'Chuyển khoản',
        paymentTermType: 'SAME_DAY' as const,
        receiveDateText: 'ngày 30 tháng 09 năm 2026',
        totalAmount: lines.reduce((sum, line) => sum + line.lineTotal, 0),
        deliveryLocation: 'Hải Phòng',
        driverNames: 'Phùng Văn Phương',
        lines,
        paymentPlans: [],
    }
}

function renderSample(kind: SalesPrintKind, content: SalesPrintContent) {
    const seller = { ...SAMPLE_SELLER }
    const buyer = { ...SAMPLE_BUYER }
    switch (kind) {
        case 'RETAIL_ORDER':
            return renderSalesOrderPrintHtml(sampleOrder('RETAIL'), content)
        case 'RETAIL_FREIGHT_ORDER':
            return renderSalesOrderPrintHtml(sampleOrder('RETAIL_FREIGHT'), content)
        case 'LOT_ORDER':
            return renderSalesOrderPrintHtml(sampleOrder('LOT'), content)
        case 'LOT_PROGRESS_ORDER':
            return renderSalesOrderPrintHtml(sampleOrder('LOT_BY_PROGRESS'), content)
        case 'ORDER_LIST':
            return renderOrderListHtml(
                {
                    periodFrom: SAMPLE_FROM,
                    periodTo: SAMPLE_DATE,
                    documentDate: SAMPLE_DATE,
                    seller,
                    buyer,
                    rows: [
                        { orderDate: SAMPLE_FROM, orderNo: 'BH26090001MAU', kindLabel: 'Lẻ', approved: true, lines: [{ productName: 'Dầu Diezen 0.05S', uom: 'lít', qty: 14245 }], totalAmount: 395868550 },
                        { orderDate: SAMPLE_DATE, orderNo: 'BH26090002MAU', kindLabel: 'Lẻ theo cước', approved: true, lines: [{ productName: 'Xăng E10 RON95-III', uom: 'lít', qty: 10786 }], totalAmount: 276984480 },
                    ],
                },
                content,
            )
        case 'CONSIGNMENT_STATEMENT':
            return renderConsignmentStatementHtml(
                {
                    year: 2026,
                    month: 9,
                    periodFrom: SAMPLE_FROM,
                    periodTo: SAMPLE_DATE,
                    partyA: seller,
                    partyB: buyer,
                    summary: [{ productName: 'Dầu Diezen 0.05S', openingQty: 0, purchasedQty: 23355, deliveredQty: 23355, closingQty: 0 }],
                    deliveries: [
                        { date: SAMPLE_DATE, orderNo: 'BH26090012KHACH', vehiclePlate: '88K-4399', driverName: 'Phùng Văn Phương', warehouseName: 'Kho Hải Linh HP', productName: 'Dầu Diezen 0.05S', qty: 23355 },
                    ],
                    hasConsignment: true,
                },
                content,
            )
        case 'DEBT_RECONCILIATION':
            return renderDebtReconciliationHtml(
                {
                    periodFrom: SAMPLE_FROM,
                    periodTo: SAMPLE_DATE,
                    documentDate: new Date(Date.UTC(2026, 9, 5)),
                    seller,
                    buyer,
                    opening: 175318160,
                    salesIncrease: 6294438680,
                    otherIncrease: 0,
                    collected: 6469756840,
                    otherDecrease: 0,
                },
                content,
            )
        case 'LOT_DELIVERY_LIST':
            return renderLotDeliveryListHtml(
                {
                    invoiceNo: '00011533',
                    invoiceDate: new Date(Date.UTC(2026, 7, 1)),
                    seller,
                    buyer,
                    rows: [
                        { date: new Date(Date.UTC(2026, 7, 2)), vehiclePlate: '29C-74828', driverName: 'Phùng Tuấn Anh', qty: 18836, productName: 'Dầu Diezen 0.05S', warehouseName: 'Kho Hoàng Huy' },
                        { date: new Date(Date.UTC(2026, 7, 3)), vehiclePlate: '29H828-15', driverName: 'Hoàng Công Nguyên', qty: 22280, productName: 'Dầu Diezen 0.05S', warehouseName: 'Kho Nam Vinh' },
                    ],
                },
                content,
            )
    }
}
