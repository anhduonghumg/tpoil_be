import { BadRequestException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { tax, type Row } from 'src/modules/purchases/input-invoices/misa-input'

/**
 * Đọc XML hóa đơn điện tử (định dạng NĐ 123 / QĐ 1450) tải từ meInvoice Phát hành.
 * Chỉ lấy các thẻ cần để đối chiếu; cấu trúc thẻ cố định theo chuẩn nên không cần thư viện XML.
 */
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
function decode(s: string) {
    return s
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
            e[0] === '#' ? String.fromCodePoint(parseInt(e[1].toLowerCase() === 'x' ? e.slice(2) : e.slice(1), e[1].toLowerCase() === 'x' ? 16 : 10)) : ENTITIES[e.toLowerCase()],
        )
        .trim()
}
/** Khối đầu tiên của thẻ `name` (bỏ qua thẻ khác cùng tiền tố, VD MST ≠ MSTTCGP). */
export function block(xml: string, name: string): string | null {
    const m = new RegExp(`<${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${name}>)`).exec(xml)
    return m ? (m[1] ?? '') : null
}
export function blocks(xml: string, name: string): string[] {
    return [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1])
}
const text = (xml: string | null, name: string) => {
    const b = xml == null ? null : block(xml, name)
    return b == null ? '' : decode(b)
}
/** Thuế suất trên XML ("10%", "KCT", "KKKNT", "KHAC:x%") → mã VatRate kiểu MISA Bot. */
export function xmlRate(s: string): number | null {
    const v = s.trim().toUpperCase()
    if (v === 'KCT') return -1
    if (v === 'KKKNT') return -2
    const m = /^(\d+(?:\.\d+)?)%$/.exec(v)
    return m ? Number(m[1]) : null
}

export type IssuerInvoice = ReturnType<typeof parseInvoiceXml>
export function parseInvoiceXml(xml: string) {
    const hd = block(xml, 'HDon')
    if (hd == null || block(hd, 'DLHDon') == null) throw new BadRequestException('XML hóa đơn không đúng định dạng.')
    const general = block(hd, 'TTChung') ?? ''
    const seller = block(hd, 'NBan') ?? ''
    const buyer = block(hd, 'NMua') ?? ''
    const totals = block(hd, 'TToan') ?? ''
    const linked = block(general, 'TTHDLQuan')
    // TCHDon: 1 = thay thế, 2 = điều chỉnh → tính chất 2 / 3 như MISA Bot; không có = hóa đơn gốc.
    const kind = linked ? text(linked, 'TCHDon') : ''
    const nature = !linked ? 1 : kind === '1' ? 2 : kind === '2' ? 3 : null
    const items = blocks(block(hd, 'DSHHDVu') ?? '', 'HHDVu').map((h) => ({
        Kind: text(h, 'TChat'),
        ItemName: text(h, 'THHDVu'),
        UnitName: text(h, 'DVTinh'),
        Quantity: text(h, 'SLuong'),
        UnitPrice: text(h, 'DGia'),
        AmountWithoutVat: text(h, 'ThTien'),
        VatRate: xmlRate(text(h, 'TSuat')),
    }))
    // Mã CQT nằm ngoài DLHDon (CQT cấp sau khi người bán ký).
    const outside = hd.replace(/<DLHDon[\s\S]*?<\/DLHDon>/, '')
    return {
        template: text(general, 'KHMSHDon'),
        series: text(general, 'KHHDon'),
        invoiceNo: text(general, 'SHDon'),
        issued: text(general, 'NLap').slice(0, 10),
        currency: (text(general, 'DVTTe') || 'VND').toUpperCase(),
        sellerTax: text(seller, 'MST'),
        buyer: text(buyer, 'Ten'),
        buyerTax: text(buyer, 'MST'),
        net: text(totals, 'TgTCThue'),
        vat: text(totals, 'TgTThue'),
        total: text(totals, 'TgTTTBSo'),
        cqtCode: text(outside, 'MCCQT') || null,
        nature,
        related: linked
            ? [{ Series: text(linked, 'KHHDCLQuan'), InvoiceNo: text(linked, 'SHDCLQuan'), InvoiceDate: text(linked, 'NLHDCLQuan') }]
            : [],
        items,
    }
}

const amount = (v: string, label: string, optional = false) => {
    if (!v && optional) return new Prisma.Decimal(0)
    if (!/^-?\d+(\.\d+)?$/.test(v)) throw new BadRequestException(`XML thiếu hoặc sai ${label}.`)
    return new Prisma.Decimal(v)
}

/** Dữ liệu ghi vào OutputInvoice (nguồn ISSUER) cho một hóa đơn hệ thống. */
export function issuerRow(si: { id: string; misaTransactionId: string }, sellerTax: string, x: IssuerInvoice) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(x.issued) || !new Date(x.issued).toISOString().startsWith(x.issued))
        throw new BadRequestException('XML có ngày lập không hợp lệ.')
    const status = tax(x.sellerTax) !== tax(sellerTax) ? 'SELLER' : x.nature === 2 || x.nature === 3 ? 'CHANGE' : 'OTHER'
    const payload: Row = { source: 'ISSUER', Items: x.items, InfoND123: { Nature: x.nature }, InvoiceRelateds: x.related }
    return {
        source: 'ISSUER',
        connectionId: null,
        salesInvoiceId: si.id,
        externalId: si.misaTransactionId,
        transId: si.misaTransactionId,
        invoiceNo: x.invoiceNo,
        series: x.series,
        template: x.template,
        issued: new Date(x.issued),
        buyer: x.buyer,
        buyerTax: x.buyerTax,
        sellerTax: x.sellerTax,
        currency: x.currency,
        net: amount(x.net, 'tiền trước thuế'),
        vat: amount(x.vat, 'tiền thuế', true),
        total: amount(x.total, 'tổng tiền'),
        status,
        // Phát hành không cho biết hóa đơn đã bị thay thế / điều chỉnh về sau — chỉ biết tính chất của chính nó.
        sourceStatus: null,
        processing: null,
        cqtCode: x.cqtCode,
        hasXml: true,
        hasPdf: false,
        search: [x.buyer, x.buyerTax, x.invoiceNo, x.series, x.cqtCode ?? '', ...x.items.map((i) => i.ItemName)].join(' '),
        payload: payload as Prisma.InputJsonObject,
    }
}
