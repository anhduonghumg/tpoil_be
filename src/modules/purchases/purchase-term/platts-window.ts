import { Prisma, PriceSource } from '@prisma/client'

type QuoteReader = { commodityPriceQuote: Prisma.TransactionClient['commodityPriceQuote'] }

export type PlattsDay = { quoteDate: Date; priceUsdPerBbl: number }

/**
 * Cửa sổ ngày giá Platts quanh ngày mốc T (chỉ đếm ngày có giá):
 * - `after = 0` (bảng tạm tính): `limit` ngày có giá gần nhất TRƯỚC ngày mốc, tức tới T-1, không lấy ngày T.
 * - `after > 0` (bảng chính thức, bảng sếp – T±5): `after` ngày có giá trước T, ngày T (nếu có giá), `after` ngày có giá sau T.
 */
export async function findPlattsWindow(db: QuoteReader, productId: string, baseDate: string | Date, limit = 11, after = 0): Promise<PlattsDay[]> {
    const take = Math.min(Math.max(Number(limit || 11), 1), 30)
    const side = Math.min(Math.max(Number(after || 0), 0), take)
    const day = typeof baseDate === 'string' ? baseDate.slice(0, 10) : baseDate.toISOString().slice(0, 10)
    // quoteDate là cột DATE: lưu 00:00 UTC.
    const anchor = new Date(`${day}T00:00:00.000Z`)
    const where = { productId, source: PriceSource.PLATTS }

    const [before, onDay, afterRows] = await Promise.all([
        db.commodityPriceQuote.findMany({
            where: { ...where, quoteDate: { lt: anchor } },
            orderBy: { quoteDate: 'desc' },
            take: side ? side : take,
        }),
        side ? db.commodityPriceQuote.findFirst({ where: { ...where, quoteDate: anchor } }) : Promise.resolve(null),
        side
            ? db.commodityPriceQuote.findMany({
                  where: { ...where, quoteDate: { gt: anchor } },
                  orderBy: { quoteDate: 'asc' },
                  take: side,
              })
            : Promise.resolve([]),
    ])

    return [...before.reverse(), ...(onDay ? [onDay] : []), ...afterRows].map((x) => ({
        quoteDate: x.quoteDate,
        priceUsdPerBbl: Number(x.priceUsdPerBbl),
    }))
}
