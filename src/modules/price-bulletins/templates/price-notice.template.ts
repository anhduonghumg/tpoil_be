import { NOTICE_BACKGROUND_DATA_URI, NOTICE_BACKGROUND_SIZE } from './notice-background.asset'
import { NOTICE_FONT_FACES_CSS } from './notice-fonts.asset'
import type { PriceDocData } from './price-doc.types'

/** Ảnh thông báo vuông đúng khổ ấn phẩm mẫu, tính bằng px. */
export const PRICE_NOTICE_WIDTH = NOTICE_BACKGROUND_SIZE

/*
 * Toạ độ các vùng vẽ đè, đo trên ảnh mẫu 1254×1254. Đổi ảnh nền thì đo lại mấy số này.
 */
/** Dòng "Từ 15h00 ngày 24/09/2026" bên trong khung thời gian áp dụng. */
const WHEN_BOX = { left: 232, top: 519, width: 494, height: 61 }
/** Thẻ bảng giá trắng đầu xanh. */
const TABLE_BOX = { left: 26, top: 603, width: 1204, height: 400 }
/** Chiều cao hai hàng tiêu đề bảng: tên vùng, rồi giá cũ/giá mới. */
const HEAD_ROW_1 = 52
const HEAD_ROW_2 = 67
/** Bề ngang cột trên mẫu hai vùng: mặt hàng, V1 cũ/mới/±, V2 cũ/mới, chênh lệch. */
const TWO_REGION_COLS = [287, 147, 147, 150, 157, 158, 158]
/** Icon cây bơm và giọt dầu cắt thẳng từ cột mặt hàng của ảnh mẫu (x, y, rộng, cao). */
const PUMP_SPRITE = { x: 36, y: 732, w: 46, h: 52 }
const DROP_SPRITE = { x: 36, y: 870, w: 46, h: 52 }

function escapeHtml(value: string) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
}

/** 23270 → "23.270". Bảng giá luôn là số nguyên đồng nên không cần phần thập phân. */
function money(value: number) {
    return Math.round(value).toLocaleString('vi-VN')
}

/** Chênh lệch in kèm dấu, và đó chính là thứ người đọc dò đầu tiên. */
function signed(value: number | null) {
    if (value == null) return '—'
    if (value === 0) return '0'
    return `${value > 0 ? '+' : '-'}${money(Math.abs(value))}`
}

function deltaClass(value: number | null) {
    if (value == null || value === 0) return 'flat'
    return value > 0 ? 'up' : 'down'
}

const DATE_LABEL = (date: Date) =>
    `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`

const HOUR_LABEL = (date: Date) =>
    `${String(date.getHours()).padStart(2, '0')}h${String(date.getMinutes()).padStart(2, '0')}`

/** "Đồng/lít" → "Đồng/Lít", đúng cách viết trên mẫu. */
const UNIT_LABEL = (uom: string) => uom.replace(/\/(\p{L})/u, (_, c: string) => `/${c.toUpperCase()}`)

const sprite = (s: { x: number; y: number; w: number; h: number }) =>
    `<span class="p-icon" style="width:${s.w}px;height:${s.h}px;background-position:-${s.x}px -${s.y}px"></span>`

/**
 * Ảnh "THÔNG BÁO ĐIỀU CHỈNH GIÁ BÁN LẺ XĂNG DẦU" gửi khách và đại lý.
 *
 * Nền là nguyên ấn phẩm mẫu, nên mọi thứ cố định ra đúng như mẫu. Template chỉ vẽ đè hai
 * chỗ đổi theo kỳ: dòng ngày giờ áp dụng và thẻ bảng giá, đặt đúng toạ độ của chúng trên mẫu.
 * Mỗi vùng một nhóm cột giá cũ/giá mới, riêng vùng đầu có thêm cột tăng/giảm, và khi bảng
 * đúng hai vùng thì có cột chênh lệch V2/V1. Nhiều hơn hai vùng thì cột chênh lệch tự ẩn.
 * Bảng giữ nguyên khung của mẫu: ít dòng thì dòng giãn ra, nhiều dòng thì dòng thấp lại.
 */
export function renderPriceNoticeHtml(data: PriceDocData) {
    const { regions, rows } = data
    const showGap = regions.length === 2
    // Vùng đầu 3 cột (cũ / mới / ±), các vùng sau 2 cột (cũ / mới).
    const regionSpan = (index: number) => (index === 0 ? 3 : 2)
    const unit = escapeHtml(UNIT_LABEL(rows[0]?.uom ?? 'Đồng/lít'))
    const subHead = (label: string) => `<th class="sub">${label}<small>(${unit})</small></th>`
    // Khớp từng đường kẻ cột với mẫu khi đúng bố cục mẫu; khác đi thì để trình duyệt tự chia.
    const colgroup = showGap
        ? `<colgroup>${TWO_REGION_COLS.map((w) => `<col style="width:${w}px" />`).join('')}</colgroup>`
        : ''
    const rowHeight = Math.floor((TABLE_BOX.height - HEAD_ROW_1 - HEAD_ROW_2) / Math.max(rows.length, 1))
    // Mẫu có 4 dòng cao ~70px; dòng thấp lại thì chữ nhỏ theo cho khỏi chạm kẻ.
    const numSize = Math.min(34, Math.max(22, Math.round(rowHeight * 0.44)))

    const groupHeader = regions
        .map(
            (region, index) =>
                `<th colspan="${regionSpan(index)}" class="grp">${escapeHtml(region.name)}</th>`,
        )
        .join('')

    const subHeader = regions
        .map(
            (_, index) =>
                subHead('Giá cũ') + subHead('Giá mới') + (index === 0 ? subHead('Tăng +/Giảm -') : ''),
        )
        .join('')

    const body = rows
        .map((row) => {
            const icon = sprite(/^xăng/i.test(row.noticeName) ? PUMP_SPRITE : DROP_SPRITE)
            const cells = regions
                .map((region, index) => {
                    const cell = row.cells.find((item) => item.regionId === region.id)
                    const old = cell?.oldPrice == null ? '—' : money(cell.oldPrice)
                    const next = cell == null ? '—' : money(cell.newPrice)
                    const delta =
                        index === 0
                            ? `<td class="num delta ${deltaClass(cell?.delta ?? null)}">${signed(
                                  cell?.delta ?? null,
                              )}</td>`
                            : ''
                    return `<td class="num old">${old}</td><td class="num new">${next}</td>${delta}`
                })
                .join('')
            const gap = showGap
                ? `<td class="num gap">${row.regionGap == null ? '—' : money(row.regionGap)}</td>`
                : ''
            return `<tr><td class="product"><div>${icon}<span>${escapeHtml(
                row.noticeName,
            )}</span></div></td>${cells}${gap}</tr>`
        })
        .join('')

    return `<!doctype html>
<html lang="vi"><head><meta charset="utf-8" />
<style>
  ${NOTICE_FONT_FACES_CSS}
  * { box-sizing: border-box; }
  body {
    position: relative; margin: 0; overflow: hidden;
    width: ${NOTICE_BACKGROUND_SIZE}px; height: ${NOTICE_BACKGROUND_SIZE}px;
    font-family: 'TP Oswald', 'Bahnschrift', 'Arial Narrow', Arial, sans-serif;
    color: #111111;
    background: url('${NOTICE_BACKGROUND_DATA_URI}') 0 0 / ${NOTICE_BACKGROUND_SIZE}px ${NOTICE_BACKGROUND_SIZE}px no-repeat;
  }

  /* ---------- Ngày giờ áp dụng: che dòng ngày của mẫu bằng đúng màu kem của khung ---------- */
  .when {
    position: absolute; left: ${WHEN_BOX.left}px; top: ${WHEN_BOX.top}px;
    width: ${WHEN_BOX.width}px; height: ${WHEN_BOX.height}px;
    display: flex; align-items: center; justify-content: center; gap: 10px;
    background: linear-gradient(90deg, #fdfcf1 0%, #fefefa 45%, #fffaea 100%);
    font-weight: 500; line-height: 1; white-space: nowrap;
  }
  .when .w { font-size: 39px; font-weight: 600; color: #1c2a8c; }
  .when b { font-size: 46px; font-weight: 500; color: #e3161b; }

  /* ---------- Bảng giá: phủ kín thẻ bảng của mẫu ---------- */
  .card {
    position: absolute; left: ${TABLE_BOX.left}px; top: ${TABLE_BOX.top}px;
    width: ${TABLE_BOX.width}px; min-height: ${TABLE_BOX.height}px;
    border-radius: 14px; overflow: hidden; background: #ffffff;
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.9);
  }
  table { width: 100%; border-collapse: collapse; table-layout: ${showGap ? 'fixed' : 'auto'}; }
  th {
    color: #ffffff; font-weight: 400; text-align: center; line-height: 1.12;
    background: linear-gradient(180deg, #13805a 0%, #0b5d45 55%, #03483a 100%);
    border-left: 1px solid rgba(255, 255, 255, 0.35);
    padding: 0 4px;
  }
  th:first-child { border-left: none; }
  thead tr:first-child th { height: ${HEAD_ROW_1}px; }
  thead tr:last-child th { height: ${HEAD_ROW_2}px; border-top: 1px solid rgba(255, 255, 255, 0.35); }
  th.first { font-size: 34px; font-weight: 500; }
  th.grp { font-size: 29px; font-weight: 500; }
  th.sub { font-size: 23px; white-space: nowrap; }
  th small { display: block; font-size: 22px; }
  th.gap-head { font-size: 27px; font-weight: 500; }
  th.gap-head small { font-weight: 400; }
  td { height: ${rowHeight}px; border: 1px solid #e3e3e3; padding: 0 4px; }
  tbody tr:first-child td { border-top: none; }
  tbody tr:last-child td { border-bottom: none; }
  td:first-child { border-left: none; }
  td:last-child { border-right: none; }
  td.product > div { display: flex; align-items: center; gap: 10px; padding-left: 8px; }
  td.product span:last-child { font-size: 24px; color: #2d2fa8; white-space: nowrap; }
  .p-icon {
    flex: none; display: block; margin: 0 2px 0 -2px;
    background-image: url('${NOTICE_BACKGROUND_DATA_URI}');
    background-size: ${NOTICE_BACKGROUND_SIZE}px ${NOTICE_BACKGROUND_SIZE}px;
  }
  td.num { text-align: center; font-size: ${numSize}px; font-weight: 600; letter-spacing: 0.3px; }
  td.old { color: #111111; }
  td.new { color: #e3161b; background: #fcf3d0; }
  /* Tăng xanh, giảm đỏ, đứng giá xám — đọc được biến động từ màu trước cả khi nhìn dấu. */
  td.delta.up { color: #1b6b35; }
  td.delta.down { color: #e3161b; }
  td.delta.flat { color: #6b7280; }
  td.gap { color: #1b6b35; }
</style></head>
<body>
  <div class="when">
    <span class="w">Từ</span><b>${HOUR_LABEL(data.effectiveFrom)}</b><span class="w">ngày</span><b>${DATE_LABEL(
        data.effectiveFrom,
    )}</b>
  </div>

  <div class="card">
    <table>
      ${colgroup}
      <thead>
        <tr>
          <th class="first" rowspan="2">Mặt hàng</th>
          ${groupHeader}
          ${showGap ? `<th class="gap-head" rowspan="2">Chênh lệch<br />V2/V1<small>(${unit})</small></th>` : ''}
        </tr>
        <tr>${subHeader}</tr>
      </thead>
      <tbody>${body}</tbody>
    </table>
  </div>
</body></html>`
}
