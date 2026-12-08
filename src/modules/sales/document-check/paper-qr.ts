import { createHmac } from 'node:crypto'
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib'
import * as QRCode from 'qrcode'

/**
 * Mã QR trên bản in giấy (Theo dõi chứng từ): mỗi lần in một chứng từ có số thứ tự riêng (DocumentCheckEvent.seq);
 * mã QR mang số đó kèm chữ ký ngắn để không đoán / làm giả được. Quét bản khách ký gửi về là biết đúng tờ nào, bản
 * nội dung nào, in lần mấy.
 *
 * Cách đóng mã: lúc dựng HTML, đầu mỗi chứng từ có một dấu chữ ẩn (trắng, cao 0) "TPQRMARK<seq>X"; dựng PDF xong
 * tìm dấu để biết chứng từ bắt đầu ở trang nào (nhiều chứng từ gộp chung một file), rồi vẽ QR vào lề dưới bên phải
 * mọi trang của chứng từ đó.
 */

const PREFIX = 'TPCT'
const MARK = /TPQRMARK(\d+)X/
const secret = () => process.env.SETTINGS_SECRET || process.env.SESSION_SECRET || 'tpoil-paper-qr'
const signature = (seq: number) => createHmac('sha256', secret()).update(`paper:${seq}`).digest('hex').slice(0, 8)

export const qrPayload = (seq: number) => `${PREFIX}:${seq}:${signature(seq)}`

/**
 * Đọc nội dung quét được (hoặc số gõ tay dưới mã, VD "#123"). Mã QR phải đúng chữ ký; số gõ tay do nhân viên đã đăng
 * nhập nhập vào nên tin được.
 */
export function parsePaperCode(raw: string): { seq: number; manual: boolean } | null {
    const text = raw.trim()
    const qr = new RegExp(`^${PREFIX}:(\\d{1,10}):([0-9a-f]{8})$`, 'i').exec(text)
    if (qr) {
        const seq = Number(qr[1])
        return signature(seq) === qr[2].toLowerCase() ? { seq, manual: false } : null
    }
    const manual = /^#?\s*(\d{1,10})$/.exec(text)
    return manual ? { seq: Number(manual[1]), manual: true } : null
}

/** Dấu ẩn chèn ngay sau <body> của HTML một chứng từ. */
export function withPrintMark(html: string, seq: number) {
    const mark = `<div style="height:0;overflow:visible;color:#fff;font-size:2px;line-height:0">TPQRMARK${seq}X</div>`
    return /<body[^>]*>/i.test(html) ? html.replace(/<body([^>]*)>/i, `<body$1>${mark}`) : `${mark}${html}`
}

/** Trang (1-based) bắt đầu của từng chứng từ theo dấu ẩn. */
export async function markPages(pdf: Buffer): Promise<Map<number, number>> {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise
    const found = new Map<number, number>()
    try {
        for (let page = 1; page <= doc.numPages; page++) {
            const pdfPage = await doc.getPage(page)
            const height = pdfPage.getViewport({ scale: 1 }).height
            const content = await pdfPage.getTextContent()
            for (const item of content.items) {
                if (!('str' in item)) continue
                const match = MARK.exec(item.str)
                // Chỗ ngắt trang giữa hai chứng từ, Chrome có thể đặt dấu (cao 0) của chứng từ sau ở cuối trang trước:
                // chỉ tính dấu nằm ở phần trên trang — đúng là trang chứng từ bắt đầu.
                if (!match || item.transform[5] < height * 0.6) continue
                const seq = Number(match[1])
                if (!found.has(seq)) found.set(seq, page)
            }
        }
    } finally {
        await doc.destroy()
    }
    return found
}

const MM = 72 / 25.4

/**
 * Vẽ QR (và nhãn nhỏ "#seq · số chứng từ · v<bản> · in lần n") vào lề dưới bên phải mọi trang của từng chứng từ.
 * Chứng từ không tìm thấy dấu (lỗi bất thường) thì bỏ qua, không làm hỏng bản in.
 */
export async function stampPrintQrs(
    pdf: Buffer,
    prints: { seq: number; documentNo: string; version: number; printNo: number }[],
    findStarts: (pdf: Buffer) => Promise<Map<number, number>> = markPages,
): Promise<Buffer> {
    if (!prints.length) return pdf
    const starts = await findStarts(pdf)
    const ordered = prints.filter((p) => starts.has(p.seq)).sort((a, b) => starts.get(a.seq)! - starts.get(b.seq)!)
    if (!ordered.length) return pdf
    const doc = await PDFDocument.load(pdf)
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const total = doc.getPageCount()
    for (let i = 0; i < ordered.length; i++) {
        const print = ordered[i]
        const from = starts.get(print.seq)!
        const to = i + 1 < ordered.length ? starts.get(ordered[i + 1].seq)! - 1 : total
        const qr = QRCode.create(qrPayload(print.seq), { errorCorrectionLevel: 'M' })
        const count = qr.modules.size
        // 11 mm, cách mép dưới 4,5 mm (máy in thường không in được sát mép ~4 mm), thẳng lề phải nội dung (12 mm).
        const size = 11 * MM
        const cell = size / count
        const label = `#${print.seq} · ${print.documentNo.replace(/[^\x20-\x7e]/g, '')} · v${print.version} · in lan ${print.printNo}`
        for (let index = from; index <= to; index++) {
            const page = doc.getPage(index - 1)
            const { width } = page.getSize()
            const x0 = width - 12 * MM - size
            const y0 = 4.5 * MM
            // Nền trắng (vùng yên tĩnh) để máy quét bắt mã dễ hơn.
            page.drawRectangle({ x: x0 - cell * 2, y: y0 - cell * 2, width: size + cell * 4, height: size + cell * 4, color: rgb(1, 1, 1) })
            for (let row = 0; row < count; row++) {
                for (let col = 0; col < count; col++) {
                    if (!qr.modules.get(row, col)) continue
                    page.drawRectangle({ x: x0 + col * cell, y: y0 + size - (row + 1) * cell, width: cell, height: cell, color: rgb(0, 0, 0) })
                }
            }
            const fontSize = 5.5
            page.drawText(label, { x: x0 - 1.5 * MM - font.widthOfTextAtSize(label, fontSize), y: y0 + 1 * MM, size: fontSize, font, color: rgb(0.35, 0.35, 0.35) })
        }
    }
    return Buffer.from(await doc.save())
}
