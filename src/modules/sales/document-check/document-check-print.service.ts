import { BadRequestException, Injectable } from '@nestjs/common'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { SalesOrderPrintService } from '../sales-order-print.service'
import { SalesConsignmentStatementService } from '../sales-consignment-statement.service'
import { DocumentCheckService, type PaperPrintContext } from './document-check.service'

/** Mỗi lần in bộ chứng từ tối đa bấy nhiêu tờ (một file PDF). */
const SET_PRINT_LIMIT = 300

/**
 * In bộ chứng từ tháng (bản giấy): mọi tờ còn phát sinh mà chưa đủ của các bộ đã chọn, gộp một file — mỗi khách
 * theo thứ tự đơn lô, đơn lẻ (theo ngày, số đơn) rồi bảng kê giao nhận. Đi qua chặn in trùng như mọi lệnh in giấy.
 */
@Injectable()
export class DocumentCheckPrintService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly check: DocumentCheckService,
        private readonly orders: SalesOrderPrintService,
        private readonly statements: SalesConsignmentStatementService,
    ) {}

    async printSets(input: { setIds: string[]; includeComplete?: boolean; repAName?: string; repATitle?: string } & PaperPrintContext) {
        const items = await this.prisma.documentCheckItem.findMany({
            where: { setId: { in: input.setIds }, active: true, ...(input.includeComplete ? {} : { complete: false }) },
            orderBy: [{ set: { customer: { code: 'asc' } } }, { set: { month: 'asc' } }, { kind: 'asc' }, { documentDate: 'asc' }, { documentNo: 'asc' }],
            select: { sourceType: true, sourceKey: true },
        })
        if (!items.length) throw new BadRequestException({ code: 'NOTHING_TO_PRINT', message: 'Các bộ đã chọn không còn tờ nào cần in (đã đủ hết).' })
        if (items.length > SET_PRINT_LIMIT) {
            throw new BadRequestException({ code: 'PRINT_BATCH_TOO_LARGE', message: `Có ${items.length} tờ, mỗi lần in tối đa ${SET_PRINT_LIMIT}. Chọn ít bộ hơn.` })
        }
        const sources = items.map((item) => ({ sourceType: item.sourceType as 'SALES_ORDER' | 'CONSIGNMENT_STATEMENT', sourceKey: item.sourceKey }))
        const { buffer } = await this.check.paperPrint(sources, input, async (decorate) => {
            const htmls: string[] = []
            for (const source of sources) {
                if (source.sourceType === 'SALES_ORDER') {
                    htmls.push(decorate(source.sourceKey, await this.orders.orderHtml(source.sourceKey)))
                } else {
                    const [customerPartyId, month] = source.sourceKey.split(':')
                    const doc = await this.statements.document({ customerPartyId, month, repAName: input.repAName, repATitle: input.repATitle })
                    htmls.push(decorate(source.sourceKey, doc.html()))
                }
            }
            return { buffer: await this.orders.renderMergedPdf(htmls) }
        })
        return { buffer, count: items.length }
    }
}
