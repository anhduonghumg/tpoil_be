import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common'
import type { Request } from 'express'
import { tap } from 'rxjs/operators'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { WorkflowSyncService } from './workflow-sync.service'

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const TERM_RECEIPT = new RegExp(`/purchase-terms/receipts/(${UUID})`, 'i')
const TERM_ORDER = new RegExp(`/purchase-terms/(${UUID})`, 'i')
const TERM_CREATE = /\/purchase-terms\/?(\?|$)/i
const GOODS_RECEIPT =new RegExp(`/goods-receipts/(${UUID})`, 'i')
/** Đơn mua thương mại lô: đơn, rút lô, đề nghị thanh toán đều có id đơn ngay sau tiền tố. */
const LOT_ORDER = new RegExp(`/(?:purchase-orders|commercial-lot-purchases|commercial-retail-purchases|commercial-purchases)/(${UUID})`, 'i')
const ORDER_CREATE = /\/purchase-orders\/?(\?|$)/i
const SUPPLIER_INVOICE = new RegExp(`/supplier-invoices/(${UUID})`, 'i')
const SUPPLIER_INVOICE_CREATE = /\/supplier-invoices\/?(\?|$)/i
/** Hợp đồng (hộp việc Pháp chế): sửa / xóa hợp đồng, phụ lục, file đính kèm. */
const CONTRACT = new RegExp(`/contracts/(${UUID})`, 'i')
const CONTRACT_ANY = /\/(contracts|contract-attachments)(\/|\?|$)/i
const CONTRACT_CREATE = /\/contracts\/?(\?|$)/i
/** Bán hàng: đơn bán, yêu cầu rút lô có id ngay sau tiền tố; các màn khác (lệnh xuất, hóa đơn, công nợ...) soát lại hồ sơ bán hàng. */
const SALES_ORDER = new RegExp(`/sales-(?:orders|lot-orders)/(${UUID})`, 'i')
const SALES_WITHDRAWAL = new RegExp(`/sales-withdrawals/(${UUID})`, 'i')
const SALES_ORDER_CREATE = /\/sales-orders\/?(\?|$)/i
const SALES_ANY = /\/(sales-[a-z-]+|receivables|customer-receipts)(\/|\?|$)/i
/** Các thao tác ở phòng khác có thể làm đổi bước của hồ sơ TERM / đơn lô. */
const OTHER_PATHS = [/\/banking\//i, /\/ship-charter/i, /\/charter-orders/i, /\/goods-receipts/i, /\/purchase-orders\//i]

/**
 * Sau mỗi thao tác ghi (POST/PATCH/PUT/DELETE) thành công trên chứng từ liên quan,
 * tính lại việc của hồ sơ đó. Không chặn phản hồi; lỗi chỉ ghi log, vòng soát định kỳ sẽ sửa.
 */
@Injectable()
export class WorkflowSyncInterceptor implements NestInterceptor {
    constructor(
        private readonly sync: WorkflowSyncService,
        private readonly prisma: PrismaService,
    ) {}

    intercept(context: ExecutionContext, next: CallHandler) {
        const req = context.switchToHttp().getRequest<Request>()
        if (!req || req.method === 'GET' || req.method === 'OPTIONS') return next.handle()
        const path = req.originalUrl ?? req.url ?? ''
        return next.handle().pipe(tap({ next: (body: unknown) => void this.dispatch(path, body) }))
    }

    private async dispatch(path: string, body: unknown) {
        try {
            const field = (key: 'id' | 'purchaseOrderId') => {
                const b = body as Record<string, any> | null
                return (b?.[key] ?? b?.data?.[key]) as string | undefined
            }
            if (SALES_ANY.test(path)) {
                const orderId = SALES_ORDER.exec(path)?.[1] ?? (SALES_ORDER_CREATE.test(path) ? field('id') : undefined)
                const withdrawalId = SALES_WITHDRAWAL.exec(path)?.[1]
                if (orderId || withdrawalId) this.sync.scheduleSales({ orderId, withdrawalId })
                // Một thao tác có thể chạm nhiều chứng từ (duyệt hàng loạt, lệnh xuất, hóa đơn): soát thêm cả lượt bán hàng.
                else this.sync.scheduleSales()
                return
            }
            if (CONTRACT_ANY.test(path)) {
                const b = body as Record<string, any> | null
                const id = CONTRACT.exec(path)?.[1] ?? b?.contractId ?? b?.data?.contractId ?? (CONTRACT_CREATE.test(path) ? field('id') : undefined)
                return this.sync.scheduleContract(id)
            }
            // Vừa tạo đơn TERM / đơn mua lô: id nằm trong phản hồi.
            if (TERM_CREATE.test(path) || ORDER_CREATE.test(path)) {
                const id = field('id')
                if (id) return this.sync.schedule(id)
            }
            // Hóa đơn NCC: tìm đơn mua của hóa đơn.
            if (SUPPLIER_INVOICE_CREATE.test(path)) {
                const id = field('purchaseOrderId')
                if (id) return this.sync.schedule(id)
            }
            const invoice = SUPPLIER_INVOICE.exec(path)?.[1]
            if (invoice) {
                const row = await this.prisma.supplierInvoice.findUnique({ where: { id: invoice }, select: { purchaseOrderId: true } })
                if (row?.purchaseOrderId) return this.sync.schedule(row.purchaseOrderId)
            }
            const lotOrder = LOT_ORDER.exec(path)?.[1]
            if (lotOrder) return this.sync.schedule(lotOrder)
            const receipt = TERM_RECEIPT.exec(path)?.[1] ?? GOODS_RECEIPT.exec(path)?.[1]
            if (receipt) {
                const row = await this.prisma.goodsReceipt.findUnique({ where: { id: receipt }, select: { purchaseOrderId: true } })
                if (row?.purchaseOrderId) return this.sync.schedule(row.purchaseOrderId)
            }
            const order = TERM_ORDER.exec(path)?.[1]
            if (order) return this.sync.schedule(order)
            // Bảng kê chi, kế hoạch thanh toán, thuê tàu...: không rõ hồ sơ nào, soát lại cả lượt.
            if (OTHER_PATHS.some((re) => re.test(path))) this.sync.scheduleAll()
            // Thu tiền khách khớp qua sao kê ngân hàng: công nợ đổi, soát lại việc thu tiền.
            if (/\/banking\//i.test(path)) this.sync.scheduleSales()
        } catch {
            // Bỏ qua: vòng soát định kỳ sẽ đồng bộ lại.
        }
    }
}
