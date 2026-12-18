import { Prisma } from '@prisma/client'
import { block, issuerRow, parseInvoiceXml, xmlRate } from './issuer-xml'
import { issuerDiffs, type SystemInvoice } from './output-match'

const D = Prisma.Decimal
/** Mẫu XML theo QĐ 1450 (rút gọn), giống bản meInvoice trả ở /invoice/Download. */
const xml = (opts: { related?: string; mccqt?: string | null; seller?: string; qty?: string } = {}) => `<?xml version="1.0" encoding="utf-8"?>
<HDon><DLHDon Id="data"><TTChung><PBan>2.0.1</PBan><THDon>HÓA ĐƠN GIÁ TRỊ GIA TĂNG</THDon><KHMSHDon>1</KHMSHDon><KHHDon>C26TPL</KHHDon>
<SHDon>21</SHDon><NLap>2026-12-10</NLap><DVTTe>VND</DVTTe><TGia>1</TGia><HTTToan>TM/CK</HTTToan><MSTTCGP>0101243150</MSTTCGP>${opts.related ?? ''}</TTChung>
<NDHDon><NBan><Ten>CÔNG TY TP OIL</Ten><MST>${opts.seller ?? '2802198911'}</MST><DChi>Thanh Hóa</DChi></NBan>
<NMua><Ten>Công ty A &amp; B</Ten><MST>0104065410</MST><DChi>Hà Nội</DChi></NMua>
<DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Dầu DO 0,05S</THHDVu><DVTinh>Lít</DVTinh><SLuong>${opts.qty ?? '100'}</SLuong><DGia>10000</DGia><ThTien>1000000</ThTien><TSuat>KCT</TSuat></HHDVu>
<HHDVu><TChat>4</TChat><STT>2</STT><THHDVu>Giao tại kho</THHDVu><TSuat/></HHDVu></DSHHDVu>
<TToan><TgTCThue>1000000</TgTCThue><TgTThue>0</TgTThue><TgTTTBSo>1000000</TgTTTBSo><TgTTTBChu>Một triệu đồng</TgTTTBChu></TToan></NDHDon></DLHDon>
<DSCKS><NBan><Signature>…</Signature></NBan></DSCKS>${opts.mccqt === null ? '' : `<MCCQT Id="Id-1">${opts.mccqt ?? 'M1-26-ABCDE'}</MCCQT>`}</HDon>`

const si: SystemInvoice = {
    id: 'si',
    status: 'ISSUED',
    documentType: 'ORIGINAL',
    invoiceDate: new Date('2026-12-10'),
    buyerTaxCode: '0104065410',
    currency: 'VND',
    taxTotal: new D(0),
    grandTotal: new D(1000000),
    misaInvoiceNo: '00000021',
    misaSerial: '1C26TPL',
    misaTransactionId: 'TX1',
    lines: [{ qty: new D(100), unitPrice: new D(10000), taxRateName: 'KCT' }],
    corrections: [],
}
const row = (x = xml()) => issuerRow({ id: 'si', misaTransactionId: 'TX1' }, '2802198911', parseInvoiceXml(x))

test('reads header, parties, totals, lines and the CQT code from NĐ123 XML', () => {
    const p = parseInvoiceXml(xml())
    expect(p).toMatchObject({
        template: '1',
        series: 'C26TPL',
        invoiceNo: '21',
        issued: '2026-12-10',
        currency: 'VND',
        sellerTax: '2802198911',
        buyer: 'Công ty A & B',
        buyerTax: '0104065410',
        net: '1000000',
        vat: '0',
        total: '1000000',
        cqtCode: 'M1-26-ABCDE',
        nature: 1,
        related: [],
    })
    expect(p.items).toHaveLength(2)
    expect(p.items[0]).toMatchObject({ Kind: '1', ItemName: 'Dầu DO 0,05S', Quantity: '100', UnitPrice: '10000', VatRate: -1 })
    // <MST> không được bắt nhầm <MSTTCGP> của tổ chức cung cấp giải pháp.
    expect(block('<MSTTCGP>9</MSTTCGP><MST>1</MST>', 'MST')).toBe('1')
    expect(xmlRate('8%')).toBe(8)
    expect(xmlRate('KKKNT')).toBe(-2)
    expect(xmlRate('KHAC:3.5%')).toBeNull()
})

test('reads replacement / adjustment links', () => {
    const rel = (k: string) =>
        `<TTHDLQuan><TCHDon>${k}</TCHDon><LHDCLQuan>1</LHDCLQuan><KHMSHDCLQuan>1</KHMSHDCLQuan><KHHDCLQuan>C26TPL</KHHDCLQuan><SHDCLQuan>15</SHDCLQuan><NLHDCLQuan>2026-12-01</NLHDCLQuan></TTHDLQuan>`
    expect(parseInvoiceXml(xml({ related: rel('1') }))).toMatchObject({
        nature: 2,
        related: [{ Series: 'C26TPL', InvoiceNo: '15', InvoiceDate: '2026-12-01' }],
    })
    expect(parseInvoiceXml(xml({ related: rel('2') })).nature).toBe(3)
    expect(row(xml({ related: rel('2') })).status).toBe('CHANGE')
})

test('rejects text that is not an invoice XML', () => {
    expect(() => parseInvoiceXml('<html>lỗi</html>')).toThrow()
    expect(() => row(xml().replace('<TgTTTBSo>1000000</TgTTTBSo>', ''))).toThrow('tổng tiền')
})

test('builds an ISSUER row tied to the system invoice', () => {
    const o = row()
    expect(o).toMatchObject({
        source: 'ISSUER',
        connectionId: null,
        salesInvoiceId: 'si',
        externalId: 'TX1',
        status: 'OTHER',
        sourceStatus: null,
        hasXml: true,
    })
    expect(o.total.toString()).toBe('1000000')
    expect(row(xml({ seller: '0100000000' })).status).toBe('SELLER')
})

test('an identical issuer copy matches; number, CQT code and lines are checked', () => {
    expect(issuerDiffs(row(), si)).toEqual([])
    expect(issuerDiffs(row(), { ...si, misaInvoiceNo: '00000022' }).map((d) => d.kind)).toEqual(['NUMBER'])
    expect(issuerDiffs(row(xml({ mccqt: null })), si).map((d) => d.kind)).toEqual(['CQT_CODE'])
    expect(issuerDiffs(row(xml({ qty: '99' })), si).map((d) => d.kind)).toEqual(['LINE_QTY'])
    // Hệ thống đã thay thế: Phát hành không báo "bị thay thế", nên không báo lệch trạng thái.
    expect(issuerDiffs(row(), { ...si, status: 'REPLACED' })).toEqual([])
})
