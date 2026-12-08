import { Prisma } from '@prisma/client'
import { salesLineNetAmount } from './sales-order-amount'

/** Cột của dòng đơn cần để tính giá trị đơn gồm VAT. */
export const PAYMENT_PLAN_LINE_SELECT = {
    orderedActualQty: true,
    unitPrice: true,
    discountAmount: true,
    taxRate: true,
    vatRate: { select: { rate: true, isExempt: true } },
    lotPosition: { select: { totalQty: true, adjustedQty: true } },
} satisfies Prisma.SalesOrderLineSelect

type VatSource = { rate: Prisma.Decimal; isExempt: boolean }

type PaymentPlanLine = {
    orderedActualQty: Prisma.Decimal
    unitPrice: Prisma.Decimal
    discountAmount: Prisma.Decimal | null
    taxRate: Prisma.Decimal | null
    vatRate?: VatSource | null
    lotPosition?: { totalQty: Prisma.Decimal; adjustedQty: Prisma.Decimal } | null
}

/** Thuế mặc định khi dòng đơn chưa khai thuế — cùng nguồn với bước lập hóa đơn. */
export async function loadDefaultVat(db: Pick<Prisma.TransactionClient, 'invoiceProviderConfig'>): Promise<VatSource | null> {
    const config = await db.invoiceProviderConfig.findFirst({
        where: { active: true },
        select: { defaultVatRate: { select: { rate: true, isExempt: true } } },
    })
    return config?.defaultVatRate ?? null
}

/**
 * Giá trị đơn gồm VAT — cùng cách tính với hóa đơn (SalesInvoicesService.vatOf): đơn giá trên
 * đơn là giá chưa thuế, còn số khách phải trả mỗi đợt chia trên tổng thanh toán của hóa đơn.
 */
export function paymentPlanOrderTotal(lines: PaymentPlanLine[], fallback: VatSource | null) {
    return lines.reduce((sum, line) => {
        // Lô đã điều chỉnh giảm thì phần giảm không còn phải thu.
        const qty = line.lotPosition
            ? new Prisma.Decimal(line.lotPosition.totalQty).minus(line.lotPosition.adjustedQty)
            : line.orderedActualQty
        const net = salesLineNetAmount({ unitPrice: line.unitPrice, discountAmount: line.discountAmount, orderedActualQty: qty })
        const vat = line.vatRate ?? (line.taxRate == null ? fallback : null)
        const rate = vat
            ? vat.isExempt
                ? new Prisma.Decimal(0)
                : new Prisma.Decimal(vat.rate).div(100)
            : new Prisma.Decimal(line.taxRate ?? 0)
        return sum.plus(net).plus(net.mul(rate))
    }, new Prisma.Decimal(0))
}

/**
 * Số tiền từng đợt, cùng cách chia với lúc phát hành hóa đơn: theo tỷ lệ (hoặc theo tỷ trọng
 * số tiền đã khai), đợt cuối nhận phần còn lại để tổng luôn khớp.
 */
export function paymentPlanAmounts(
    plans: Array<{ percent: Prisma.Decimal | null; amount: Prisma.Decimal | null }>,
    total: Prisma.Decimal,
) {
    const weightTotal = plans.reduce((sum, plan) => sum.plus(plan.amount ?? 0), new Prisma.Decimal(0))
    let allocated = new Prisma.Decimal(0)
    return plans.map((plan, index) => {
        if (index === plans.length - 1) return total.minus(allocated)
        const weight = plan.percent
            ? new Prisma.Decimal(plan.percent).div(100)
            : weightTotal.isZero()
              ? new Prisma.Decimal(0)
              : new Prisma.Decimal(plan.amount ?? 0).div(weightTotal)
        const amount = total.mul(weight).toDecimalPlaces(2)
        allocated = allocated.plus(amount)
        return amount
    })
}
