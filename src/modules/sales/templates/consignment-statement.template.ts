/**
 * Mẫu "BẢNG KÊ CHI TIẾT GIAO NHẬN HÀNG KIÊM ĐỐI CHIẾU HÀNG GỬI" theo tháng, đúng bố cục mẫu giấy
 * phòng kinh doanh đang dùng: phần I tổng hợp theo chủng loại, phần II kê từng chuyến xuất trả.
 */

export type ConsignmentParty = {
    name: string
    address: string
    taxCode: string
    representativeName: string
    representativeTitle: string
}

export type ConsignmentSummaryRow = {
    productName: string
    openingQty: number
    purchasedQty: number
    deliveredQty: number
    closingQty: number
}

export type ConsignmentDeliveryRow = {
    date: Date
    vehiclePlate: string
    driverName: string
    warehouseName: string
    productName: string
    qty: number
}

export type ConsignmentStatementData = {
    year: number
    month: number
    periodFrom: Date
    periodTo: Date
    partyA: ConsignmentParty
    partyB: ConsignmentParty
    summary: ConsignmentSummaryRow[]
    deliveries: ConsignmentDeliveryRow[]
}

const escapeHtml = (value: string) =>
    value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

const qty = (value: number) => Math.round(value).toLocaleString('vi-VN')
const dmy = (date: Date) =>
    `${String(date.getUTCDate()).padStart(2, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${date.getUTCFullYear()}`
const dotted = (value: string, width = 38) => (value.trim() ? escapeHtml(value) : '.'.repeat(width))

export function renderConsignmentStatementHtml(data: ConsignmentStatementData) {
    const mm = String(data.month).padStart(2, '0')
    const total = (pick: (row: ConsignmentSummaryRow) => number) => data.summary.reduce((sum, row) => sum + pick(row), 0)
    const deliveredTotal = data.deliveries.reduce((sum, row) => sum + row.qty, 0)
    const { partyA: a, partyB: b } = data

    const summaryRows = data.summary
        .map(
            (row, index) => `<tr>
        <td class="c">${index + 1}</td><td>${escapeHtml(row.productName)}</td>
        <td class="r">${qty(row.openingQty)}</td><td class="r">${qty(row.purchasedQty)}</td>
        <td class="r">${qty(row.deliveredQty)}</td><td class="r">${qty(row.closingQty)}</td></tr>`,
        )
        .join('')

    const deliveryRows = data.deliveries.length
        ? data.deliveries
              .map(
                  (row) => `<tr>
        <td class="c">${dmy(row.date)}</td><td class="c">${escapeHtml(row.vehiclePlate)}</td>
        <td>${escapeHtml(row.driverName)}</td><td>${escapeHtml(row.warehouseName)}</td>
        <td>${escapeHtml(row.productName)}</td><td class="r">${qty(row.qty)}</td></tr>`,
              )
              .join('')
        : `<tr><td colspan="6" class="c muted">Không có chuyến xuất trả trong kỳ</td></tr>`

    const partyBlock = (label: string, party: ConsignmentParty) => `
  <p class="party"><b>${label}: ${escapeHtml(party.name.toUpperCase())}</b></p>
  <p>Địa chỉ: ${escapeHtml(party.address)}</p>
  <p>Mã số thuế: ${escapeHtml(party.taxCode)}</p>
  <p class="rep"><span>Đại diện: ${party.representativeName.trim() ? escapeHtml(party.representativeName) : `Ông/Bà ${dotted('')}`}</span>
     <span>Chức vụ: ${dotted(party.representativeTitle)}</span></p>`

    return `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<title>Bảng kê giao nhận kiêm đối chiếu hàng gửi ${mm}/${data.year}</title>
<style>
  body { font-family: "Times New Roman", serif; font-size: 13px; color: #000; margin: 0; }
  p { margin: 4px 0; line-height: 1.45; }
  .nation { text-align: right; margin-right: 24px; }
  .nation b { display: block; }
  .nation span { display: block; margin-right: 46px; }
  .title { text-align: center; font-weight: bold; font-size: 16px; margin: 18px 0 2px; line-height: 1.3; }
  .period { text-align: center; margin-bottom: 14px; }
  .party { margin-top: 10px; }
  .rep { display: flex; justify-content: space-between; }
  .rep span:last-child { margin-right: 40px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; page-break-inside: auto; }
  tr { page-break-inside: avoid; }
  th, td { border: 1px solid #000; padding: 5px 6px; }
  th { font-weight: bold; text-align: center; }
  .c { text-align: center; } .r { text-align: right; } .muted { color: #666; }
  .summary-table { width: 88%; margin-left: 6%; }
  .totals { text-align: right; font-size: 11px; font-weight: bold; margin-top: 6px; }
  .section { margin-top: 18px; }
  .signs { display: flex; justify-content: space-around; margin-top: 14px; font-weight: bold; }
</style></head><body>
  <div class="nation"><b>CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM</b><span>Độc lập - Tự do - Hạnh phúc</span></div>
  <div class="title">BẢNG KÊ CHI TIẾT GIAO NHẬN HÀNG<br>KIÊM ĐỐI CHIẾU HÀNG GỬI THÁNG ${mm} NĂM ${data.year}</div>
  <div class="period">(Từ ngày ${dmy(data.periodFrom)} đến ngày ${dmy(data.periodTo)} )</div>

  <p>Căn cứ vào hợp đồng và các phụ lục hợp đồng đã ký giữa ${escapeHtml(a.name.toUpperCase())} và ${escapeHtml(b.name.toUpperCase())};</p>
  <p>Căn cứ vào tình hình mua bán hàng hóa;</p>
  <p>Hôm nay, ngày ${String(data.periodTo.getUTCDate()).padStart(2, '0')} tháng ${mm} năm ${data.year}, chúng tôi gồm:</p>
  ${partyBlock('ĐẠI DIỆN BÊN GIAO (BÊN A)', a)}
  ${partyBlock('ĐẠI DIỆN BÊN NHẬN (BÊN B)', b)}
  <p>Hai bên cùng tiến hành đối chiếu hàng hóa mua bán giao nhận hàng trong kỳ và tồn hàng gửi cuối kỳ, cụ thể như sau:</p>

  <p class="section">I. Bên A đồng ý cho bên B gửi hàng với số lượng và chủng loại:</p>
  <table class="summary-table">
    <thead><tr><th style="width:7%">STT</th><th>Chủng loại</th><th style="width:15%">Tồn đầu kỳ</th>
      <th style="width:18%">Số lượng mua bán</th><th style="width:18%">Số lượng giao nhận</th><th style="width:17%">Số lượng gửi lại</th></tr></thead>
    <tbody>${summaryRows}</tbody>
  </table>
  <div class="totals">Tổng tồn đầu kỳ: ${qty(total((r) => r.openingQty))} , Tổng SL mua bán: ${qty(total((r) => r.purchasedQty))} ,
    Tổng SL giao nhận: ${qty(total((r) => r.deliveredQty))} , Tổng SL gửi lại: ${qty(total((r) => r.closingQty))}</div>

  <p class="section">II. Bảng kê chi tiết xuất trả hàng</p>
  <table>
    <thead><tr><th style="width:12%">Ngày</th><th style="width:13%">Phương tiện</th><th>Lái xe</th>
      <th style="width:15%">Kho nhận hàng</th><th style="width:27%">Chủng loại</th><th style="width:11%">Số lượng</th></tr></thead>
    <tbody>${deliveryRows}</tbody>
  </table>
  <div class="totals">Tổng số lượng: ${qty(deliveredTotal)}</div>

  <p class="section">Biên bản này được lập thành 02 bản, mỗi bên giữ 01 bản và có giá trị về pháp lý như nhau.</p>
  <div class="signs"><span>ĐẠI DIỆN BÊN A</span><span>ĐẠI DIỆN BÊN B</span></div>
</body></html>`
}
