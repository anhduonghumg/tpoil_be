import { Prisma } from '@prisma/client'
import { orderPayableAmount } from 'src/modules/purchases/commercial-payments/order-prepayments'
import type { WorkflowCaseFacts, WorkflowFlowDef, WorkflowStepFact } from '../workflow.types'
import { COMMERCIAL_LOT_CASE_INCLUDE, commercialMoneyFacts } from './commercial-lot.flow'

export const COMMERCIAL_RETAIL_FLOW_CODE = 'COMMERCIAL_RETAIL'

/**
 * Luồng mua thương mại lẻ. Giống đơn lô: thanh toán chạy riêng, đứng trước hóa đơn; khác ở nhánh hàng:
 * - Đơn (DOC): duyệt đơn → nhận hóa đơn NCC
 * - Tiền (MONEY): đề nghị thanh toán theo đơn → NH lập kế hoạch → GĐ duyệt → NH chi → khớp sao kê
 * - Hàng (GOODS): mua hàng đề nghị nhập kho → kho duyệt nhập (nhập trước được, hàng chờ hóa đơn mở bán khi có HĐ)
 */
export const COMMERCIAL_RETAIL_FLOW: WorkflowFlowDef = {
    code: COMMERCIAL_RETAIL_FLOW_CODE,
    label: 'Mua lẻ',
    steps: [
        { key: 'approve', track: 'DOC', department: 'PURCHASE', title: 'Duyệt đơn mua lẻ', label: 'Duyệt đơn', requires: [], expectedHours: 8, action: { label: 'Duyệt đơn', path: '/purchase-orders/:caseId' } },
        { key: 'payReq', track: 'MONEY', department: 'PURCHASE', title: 'Lập đề nghị thanh toán đơn lẻ', label: 'Đề nghị TT', requires: ['approve'], expectedHours: 8, action: { label: 'Lập đề nghị', path: '/purchase-orders/:caseId?tab=payments&action=pay' } },
        { key: 'bankPlan', track: 'MONEY', department: 'BANKING', title: 'Lập kế hoạch thanh toán đơn lẻ', label: 'Kế hoạch TT', requires: ['payReq'], expectedHours: 8, action: { label: 'Lập kế hoạch', path: '/banking/payments?stage=PLAN' } },
        { key: 'directorApprove', track: 'MONEY', department: 'EXECUTIVE', title: 'Duyệt đề nghị chi đơn lẻ', label: 'GĐ duyệt chi', requires: ['bankPlan'], expectedHours: 8, action: { label: 'Duyệt chi', path: '/banking/approvals' } },
        { key: 'pay', track: 'MONEY', department: 'BANKING', title: 'Chi tiền đơn lẻ cho NCC', label: 'Chi tiền', requires: ['directorApprove'], expectedHours: 8, action: { label: 'Ghi nhận chi', path: '/banking/payments?stage=PAY' } },
        { key: 'match', track: 'MONEY', department: 'BANKING', title: 'Khớp sao kê khoản chi đơn lẻ', label: 'Khớp sao kê', requires: ['pay'], expectedHours: 24, action: { label: 'Khớp sao kê', path: '/banking/reconcile' } },
        { key: 'invoice', track: 'DOC', department: 'PURCHASE', title: 'Nhận hóa đơn NCC đơn lẻ', label: 'Hóa đơn', requires: ['approve'], expectedHours: 48, action: { label: 'Nhận hóa đơn', path: '/purchase-invoices/create?poId=:caseId' } },
        { key: 'receiptReq', track: 'GOODS', department: 'PURCHASE', title: 'Đề nghị kho nhập hàng đơn lẻ', label: 'Đề nghị nhập', requires: ['approve'], expectedHours: 24, action: { label: 'Đề nghị nhập', path: '/purchase-orders/:caseId?tab=receipts&action=receive' } },
        { key: 'stockIn', track: 'GOODS', department: 'WAREHOUSE', title: 'Duyệt nhập kho đơn lẻ', label: 'Kho nhập', requires: ['approve'], expectedHours: 24, action: { label: 'Duyệt nhập', path: '/operations/inventory-receipts' } },
    ],
}

/** Dữ liệu cần đọc của một đơn lẻ để tính việc. */
export const COMMERCIAL_RETAIL_CASE_INCLUDE = {
    supplier: { select: { code: true, name: true } },
    lines: {
        select: {
            orderedQty: true,
            unitPrice: true,
            discountAmount: true,
            taxRate: true,
            product: { select: { code: true, name: true } },
        },
        orderBy: { lineNo: 'asc' },
    },
    supplierInvoices: {
        where: { status: { not: 'VOIDED' } },
        select: { status: true, totalAmount: true, postedAt: true, createdAt: true, lines: { select: { actualQty: true } } },
    },
    termPaymentRequests: COMMERCIAL_LOT_CASE_INCLUDE.termPaymentRequests,
    receipts: {
        where: { status: { not: 'VOID' } },
        select: { status: true, createdAt: true, stockPostedAt: true, updatedAt: true, lines: { select: { actualQty: true } } },
    },
} satisfies Prisma.PurchaseOrderInclude

export type CommercialRetailCaseRecord = Prisma.PurchaseOrderGetPayload<{ include: typeof COMMERCIAL_RETAIL_CASE_INCLUDE }>

const n = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? 0 : Number(v))
const latest = (dates: (Date | null | undefined)[]) => dates.filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null
const qty = (v: number) => Math.round(v).toLocaleString('vi-VN')
const sumLines = (rows: { lines: { actualQty: Prisma.Decimal | null }[] }[]) =>
    rows.reduce((sum, row) => sum + row.lines.reduce((s, l) => s + n(l.actualQty), 0), 0)

/** Đọc chứng từ thật của đơn lẻ ra trạng thái từng bước. */
export function commercialRetailCaseFacts(order: CommercialRetailCaseRecord): WorkflowCaseFacts {
    const orderedQty = order.lines.reduce((sum, l) => sum + n(l.orderedQty), 0)
    const postedInvoices = order.supplierInvoices.filter((i) => i.status === 'POSTED')
    const draftInvoices = order.supplierInvoices.filter((i) => i.status === 'DRAFT')
    const invoicedQty = sumLines(postedInvoices)
    const invoicedAmount = postedInvoices.reduce((sum, i) => sum + n(i.totalAmount), 0)
    const payable = Math.max(Number(orderPayableAmount(order.lines)), invoicedAmount)

    const receipts = order.receipts
    const drafts = receipts.filter((r) => r.status === 'DRAFT')
    const confirmed = receipts.filter((r) => r.status === 'CONFIRMED')
    const requestedQty = sumLines(receipts)
    const receivedQty = sumLines(confirmed)
    const approved = order.status !== 'DRAFT'

    const steps: Record<string, WorkflowStepFact> = {
        approve: { applicable: true, done: approved, doneAt: order.approvedAt ?? null },
        ...commercialMoneyFacts(order.termPaymentRequests, payable),
        invoice: {
            applicable: true,
            done: postedInvoices.length > 0 && invoicedQty >= orderedQty,
            doneAt: latest(postedInvoices.map((i) => i.postedAt ?? i.createdAt)),
            note: draftInvoices.length
                ? `${draftInvoices.length} hóa đơn nháp chưa ghi sổ`
                : invoicedQty > 0 && invoicedQty < orderedQty
                  ? `Đã có hóa đơn ${qty(invoicedQty)}/${qty(orderedQty)}`
                  : null,
        },
        receiptReq: {
            applicable: true,
            // Phiếu nhập (nháp hoặc đã nhập) phủ đủ số đặt thì mua hàng hết việc đề nghị nhập.
            done: orderedQty > 0 && requestedQty >= orderedQty,
            doneAt: latest(receipts.map((r) => r.createdAt)),
            note: requestedQty > 0 && requestedQty < orderedQty ? `Còn ${qty(orderedQty - requestedQty)} chưa đề nghị nhập` : null,
        },
        stockIn: {
            // Có phiếu nhập thì mới có việc của kho; phiếu chờ duyệt mới lại mở việc.
            applicable: receipts.length > 0,
            done: receipts.length > 0 && drafts.length === 0,
            doneAt: latest(confirmed.map((r) => r.stockPostedAt ?? r.updatedAt)),
            note: drafts.length ? `${drafts.length} phiếu chờ kho duyệt` : null,
        },
    }

    const products = [...new Set(order.lines.map((l) => l.product?.code ?? l.product?.name).filter(Boolean))].join(', ')
    const supplier = order.supplier?.code ?? order.supplier?.name
    return {
        caseId: order.id,
        caseCode: order.orderNo,
        title: `${order.orderNo} · ${order.supplier?.name ?? ''}`.trim(),
        detail: [products, orderedQty ? `${qty(orderedQty)} lít` : '', supplier].filter(Boolean).join(' · '),
        openedAt: order.createdAt,
        cancelled: order.status === 'CANCELLED',
        completed: order.status === 'COMPLETED' || (approved && receivedQty >= orderedQty && invoicedQty >= orderedQty && steps.pay.done && orderedQty > 0),
        completedAt: order.status === 'COMPLETED' ? order.updatedAt : latest(confirmed.map((r) => r.stockPostedAt ?? r.updatedAt)),
        steps,
    }
}
