import { Prisma } from '@prisma/client'

type SalesLineAmountInput = {
    unitPrice: Prisma.Decimal | number | string
    discountAmount: Prisma.Decimal | number | string | null | undefined
    /** Chỉ để ghi nhận chuyến xe — không vào giá (xem salesLineNetUnitPrice). */
    transportFeeUnitPrice?: Prisma.Decimal | number | string | null
}

/**
 * Giá thu trên một đơn vị hàng = đơn giá − CK chốt.
 *
 * CK chốt là chiết khấu cuối cùng Sale/quản lý đã chốt với khách, đã tính gộp mọi thứ kể
 * cả cước. CPVC chỉ để ghi nhận chuyến xe (báo cáo vận tải, tách đơn có cước) nên KHÔNG
 * cộng vào tổng tiền, hạn mức, hóa đơn hay bản in.
 */
export function salesLineNetUnitPrice(line: SalesLineAmountInput) {
    return new Prisma.Decimal(line.unitPrice).minus(new Prisma.Decimal(line.discountAmount ?? 0))
}

export function salesLineNetAmount(
    line: SalesLineAmountInput & { orderedActualQty: Prisma.Decimal | number | string },
) {
    return new Prisma.Decimal(line.orderedActualQty).mul(salesLineNetUnitPrice(line))
}
