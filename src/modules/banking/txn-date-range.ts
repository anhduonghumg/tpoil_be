import { Prisma } from '@prisma/client'

/**
 * Lọc ngày giao dịch theo ngày (YYYY-MM-DD), tính trọn cả ngày cuối: giao dịch sao kê có giờ
 * nên "đến ngày 09/12" phải lấy tới trước 00:00 ngày 10/12, không phải đúng 00:00 ngày 09/12.
 */
export function txnDateRange(fromDate?: string, toDate?: string): Prisma.BankTransactionWhereInput {
    if (!fromDate && !toDate) return {}
    const day = (value: string) => new Date(`${value.slice(0, 10)}T00:00:00.000Z`)
    const end = toDate ? day(toDate) : null
    if (end) end.setUTCDate(end.getUTCDate() + 1)
    return {
        txnDate: {
            ...(fromDate ? { gte: day(fromDate) } : {}),
            ...(end ? { lt: end } : {}),
        },
    }
}
