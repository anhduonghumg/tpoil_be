/**
 * Nhập mẫu đơn đặt hàng từ file Excel của phòng mua (mỗi sheet một mẫu của một đối tác) vào PurchaseOrderTemplate.
 * Đọc đơn trên cùng của mỗi sheet đang hiện: tiêu đề, Kính gửi (để khớp NCC), dòng căn cứ, câu mở đầu, cột bảng,
 * điều khoản, ô ký. Số hợp đồng / phụ lục / ngày nhận / laycan được đổi thành chỗ điền tự động.
 *
 *   npx ts-node -T -r tsconfig-paths/register -r dotenv/config scripts/import-order-templates.ts "docs/DON HANG sếp thịnh.xlsx"
 *   ... --apply     (ghi vào DB; sheet đã nhập trước đó — cùng sourceSheet — thì bỏ qua)
 */
import ExcelJS from 'exceljs'
import { PrismaClient, PartyRoleType } from '@prisma/client'

type Cell = { col: number; text: string }
type Row = { r: number; cells: Cell[] }

const text = (v: any): string => {
    if (v == null) return ''
    if (typeof v === 'object') {
        if (v.richText) return v.richText.map((t: any) => t.text).join('')
        if (v.formula || v.sharedFormula) return v.result == null ? '' : String(v.result)
        if (v instanceof Date) return v.toISOString().slice(0, 10)
        if (v.text) return String(v.text)
        return ''
    }
    return String(v)
}
const clean = (s: string) => s.replace(/\s+/g, ' ').trim()

const COLUMN_RULES: Array<[RegExp, string]> = [
    [/m[ặa]t h[àa]ng|h[àa]ng h[óo]a/i, 'product'],
    [/s[ốo] l[ượu]{1,2}ng|kh[ốo]i l[ượu]{1,2}ng/i, 'qty'],
    [/b[áa]n l[ẻe]|gi[áa] bl\b|^gi[áa] b[áa]n$/i, 'retail'],
    [/chi[ếe]t kh[ấa]u/i, 'discount'],
    [/gi[áa] thanh to[áa]n|đ[ơo]n gi[áa]/i, 'unitPrice'],
    [/th[àa]nh ti[ềe]n/i, 'amount'],
    [/kho|đ[ịi]a đi[ểe]m nh[ậa]n/i, 'warehouse'],
    [/laycan/i, 'laycan'],
    [/ghi ch[úu]/i, 'note'],
    [/s[ốo] xe/i, 'vehicle'],
    [/ng[ưu][ờo]i nh[ậa]n/i, 'receiver'],
    [/cmnd|cccd/i, 'idCard'],
]

/** Đổi số liệu riêng của đơn cũ thành chỗ điền tự động. */
function placeholders(line: string, kind: 'base' | 'clause') {
    let s = line
    // Số hợp đồng / ngày ký / số phụ lục ("sô" là lỗi gõ hay gặp trong mẫu).
    s = s.replace(/(Ph[ụu] l[ụu]c(?: h[ợo]p đ[ồo]ng)?\s*s[ốôo]:?\s*)([^\s,;]+)/i, '$1{phu_luc}')
    s = s.replace(/(h[ợo]p đ[ồo]ng[^:{]*?s[ốôo]:?\s*)(.+?)(\s+(?:k[ýy]\s+)?ng[àa]y\s+)(\d{1,2}\/\d{1,2}\/\d{4})/i, '$1{hop_dong}$3{ngay_hop_dong}')
    if (kind === 'base') {
        s = s.replace(/(h[ợo]p đ[ồo]ng[^:{]*?s[ốôo]:?\s*)([^\s{][^\s;]*?)(\s*(?:k[ýy]|gi[ữu]a|đ[ãa]|;|$))/i, (all, a, _num, b) => (all.includes('{hop_dong}') ? all : `${a}{hop_dong}${b}`))
    } else {
        // Ngày nhận hàng: cả khoảng ngày (09/11-13/11/2026, 10-15/11/2026, 09-11/2025) hoặc một ngày.
        if (/nh[ậa]n h[àa]ng/i.test(s)) {
            s = s.replace(/\d{1,2}\/\d{1,2}\s*[-–]\s*\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2}\s*[-–]\s*\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2}\s*[-–]\s*\d{1,2}\/\d{4}/, '{ngay_nhan}')
        }
        s = s.replace(/(laycan\s*)([\d\/\-–\s]+\d{4})/i, '$1{laycan}')
        // "Số tiền thanh toán (105% giá trị tạm tính) 57627166800" → tự tính theo đơn.
        if (/105\s*%/.test(s)) s = s.replace(/[\d.,]{7,}\s*$/, '{tong_tien_105}')
    }
    return s
}

function parseSheet(ws: ExcelJS.Worksheet) {
    const rows: Row[] = []
    ws.eachRow((row, r) => {
        // Bỏ hàng / cột ẩn: hay còn câu chữ của đơn cũ.
        if (row.hidden) return
        const cells: Cell[] = []
        row.eachCell({ includeEmpty: false }, (c, col) => {
            if (ws.getColumn(col).hidden) return
            const t = text(c.value).replace(/\r/g, '').trim()
            if (t && !cells.some((x) => x.text === t)) cells.push({ col, text: t })
        })
        if (cells.length) rows.push({ r, cells })
    })
    const first = (row?: Row) => row?.cells[0]?.text ?? ''
    const toRow = rows.find((x) => x.cells.some((c) => /^Kính gửi/i.test(c.text)))
    const header = rows.find((x) => x.cells.some((c) => /^S?TT$/i.test(c.text)))
    if (!toRow || !header) return null
    // Cột bảng: từ ô TT sang phải, dừng ở ô đầu tiên không phải tiêu đề cột (bỏ số tính nháp bên cạnh).
    const ttIdx = header.cells.findIndex((c) => /^S?TT$/i.test(c.text))
    const columns: Array<{ key: string; label: string }> = []
    let lastCol = header.cells[ttIdx].col
    for (const c of header.cells.slice(ttIdx + 1)) {
        // Dừng ở số tính nháp hoặc khi cách quãng cột (ghi chú bên phải bảng); nhãn lạ thì bỏ qua.
        if (/^-?[\d.,]+$/.test(c.text) || c.col > lastCol + 2) break
        const rule = COLUMN_RULES.find(([re]) => re.test(c.text))
        if (!rule) {
            lastCol = c.col
            continue
        }
        if (!columns.some((x) => x.key === rule[1])) columns.push({ key: rule[1], label: clean(c.text) })
        lastCol = c.col
    }
    const within = (row: Row) => row.cells.filter((c) => c.col <= Math.max(lastCol, 7)).map((c) => c.text)
    const title = rows.find((x) => x.r < toRow.r && /^(ĐƠN|ĐỀ NGHỊ|PHIẾU)/.test(first(x)))
    const total = rows.find((x) => x.r > header.r && /^(Tổng|Cộng)/i.test(first(x)))
    const sign = total ? rows.find((x) => x.r > total.r && x.cells.some((c) => {
                  const t = c.text.trim()
                  // Dòng ký viết hoa (không nhầm câu "...xác nhận đơn đặt hàng" trong điều khoản).
                  return c.col <= lastCol + 1 && t === t.toUpperCase() && /^(XÁC NHẬN|ĐẠI DIỆN|BÊN BÁN|NHÀ CUNG CẤP|CÔNG TY)/.test(t)
              })) : undefined
    const between = (a: number, b: number) => rows.filter((x) => x.r > a && x.r < b)
    // Câu mở đầu = dòng cuối trước bảng; các dòng còn lại giữa Kính gửi và câu mở đầu (căn cứ, thông tin các bên) giữ nguyên.
    const pre = between(toRow.r, header.r)
        .map((x) => clean(within(x).join('   ')))
        .filter((t) => t && !/^Đơn vị tính/i.test(t) && !/^-?[\d.,]+$/.test(t))
    const last = pre[pre.length - 1] ?? ''
    const introIdx = /^(\d+\.\s*)?Công ty|đặt (mua )?hàng|nhu cầu/i.test(last) ? pre.length - 1 : -1
    const intro = introIdx >= 0 ? pre[introIdx] : null
    const bases = introIdx >= 0 ? pre.slice(0, introIdx) : pre
    const clauses = total && sign ? between(total.r, sign.r).map((x) => clean(within(x).join('   '))).filter((t) => t && !/^\d+([.,]\d+)?$/.test(t)) : []
    const signRows = sign ? rows.filter((x) => x.r >= sign.r && x.r <= sign.r + 1) : []
    const leftParts: string[] = []
    const rightParts: string[] = []
    for (const row of signRows) {
        for (const c of row.cells) {
            const t = clean(c.text)
            // Bỏ dòng ngày giờ / chấm chấm dưới ô ký (của đơn cũ).
            if (!t || /^\d/.test(t) || /^(Ngày|……|\.\.)/i.test(t) || !/[A-ZĐ]/.test(t[0])) continue
            if (c.col <= Math.max(2, Math.floor(lastCol / 2))) leftParts.push(t)
            else if (c.col <= lastCol + 1) rightParts.push(t)
        }
    }
    // Tên NCC: cùng ô với "Kính gửi:" hoặc ở ô bên cạnh.
    const supplierName = clean(first(toRow).replace(/^Kính gửi:?\s*/i, '')) || clean(toRow.cells[1]?.text ?? '')
    return {
        title: clean(first(title) || 'ĐƠN ĐẶT HÀNG'),
        supplierName,
        bases: bases.map((b) => (/^Căn cứ/i.test(b) ? placeholders(b, 'base') : b)),
        intro,
        columns,
        clauses: clauses.map((c) => placeholders(c, 'clause')),
        signLeft: leftParts.join('\n') || 'XÁC NHẬN NHÀ CUNG CẤP',
        signRight: rightParts.join('\n') || 'CÔNG TY THIÊN PHÚC',
    }
}

const norm = (s: string) =>
    s
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/đ/gi, 'd')
        .toUpperCase()
        .replace(/CONG TY|TNHH|CO PHAN|\bCP\b|\bMTV\b|MOT THANH VIEN|THUONG MAI|DICH VU|XANG DAU|VA\b|&|\.|,|-/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()

function scopeOf(sheet: string, title: string): 'TERM' | 'COMMERCIAL' | 'ALL' {
    if (/TERM|\bTE\b/i.test(sheet)) return 'TERM'
    if (/L[ÔO]\b|\bTM\b|\bHK\b|tm\s*$/i.test(sheet) || /MUA LÔ/i.test(title)) return 'COMMERCIAL'
    return 'ALL'
}

async function main() {
    const file = process.argv[2] ?? 'docs/DON HANG sếp thịnh.xlsx'
    const apply = process.argv.includes('--apply')
    const prisma = new PrismaClient()
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(file)
    const suppliers = await prisma.party.findMany({
        where: { roles: { some: { role: PartyRoleType.SUPPLIER } } },
        select: { id: true, code: true, name: true },
    })
    const keyed = suppliers.map((p) => ({ ...p, key: norm(p.name) }))
    const existing = new Set((await prisma.purchaseOrderTemplate.findMany({ select: { sourceSheet: true } })).map((x) => x.sourceSheet))
    const defaults = new Set<string>()
    let created = 0
    const report: string[] = []
    const showIdx = process.argv.indexOf('--show')
    if (showIdx > 0) {
        // Xem kết quả đọc một sheet: --show "TÊN SHEET"
        const ws = wb.getWorksheet(process.argv[showIdx + 1])
        console.log(JSON.stringify(ws ? parseSheet(ws) : null, null, 1))
        await prisma.$disconnect()
        return
    }
    for (const ws of wb.worksheets) {
        if (ws.state !== 'visible') continue
        const t = parseSheet(ws)
        if (!t) {
            report.push(`✗ ${ws.name}: không đọc được (thiếu Kính gửi / bảng hàng)`)
            continue
        }
        const k = norm(t.supplierName)
        // Khớp đúng tên (đã bỏ "Công ty", "TNHH"...) hoặc gần đúng (tên này chứa tên kia) — gần đúng thì ghi chú để rà.
        const exact = k.length >= 4 ? keyed.find((p) => p.key === k) : undefined
        const near =
            exact || k.length < 4
                ? undefined
                : keyed.filter((p) => p.key.length >= 4 && (k.includes(p.key) || p.key.includes(k))).sort((a, b) => b.key.length - a.key.length)[0]
        const match = exact ?? near
        const scope = scopeOf(ws.name, t.title)
        const dkey = `${match?.id ?? '-'}:${scope}`
        const isDefault = !!match && !defaults.has(dkey)
        if (match) defaults.add(dkey)
        report.push(
            `${exact ? '✓' : near ? '≈' : '?'} ${ws.name.padEnd(22)} ${scope.padEnd(10)} ${(match ? `${match.code} · ${match.name}` : `chưa khớp NCC: ${t.supplierName}`).slice(0, 70).padEnd(72)} cột ${t.columns.map((c) => c.key).join(',')} · ${t.bases.length} căn cứ · ${t.clauses.length} điều khoản`,
        )
        if (apply && !existing.has(ws.name)) {
            await prisma.purchaseOrderTemplate.create({
                data: {
                    supplierPartyId: match?.id ?? null,
                    name: ws.name.trim(),
                    scope,
                    isDefault,
                    title: t.title,
                    bases: t.bases,
                    intro: t.intro,
                    columns: t.columns,
                    clauses: t.clauses,
                    signLeft: t.signLeft,
                    signRight: t.signRight,
                    sourceSheet: ws.name,
                    note: exact
                        ? null
                        : near
                          ? `Khớp gần đúng theo tên — kiểm tra lại NCC (Kính gửi: ${t.supplierName})`
                          : `Chưa gắn NCC (Kính gửi: ${t.supplierName})`,
                },
            })
            created++
        }
    }
    console.log(report.join('\n'))
    console.log(apply ? `\nĐã tạo ${created} mẫu.` : '\nChạy thử: chưa ghi gì. Thêm --apply để ghi.')
    await prisma.$disconnect()
}

main().catch((e) => {
    console.error(e)
    process.exit(1)
})
