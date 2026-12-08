import { PDFDocument, rgb, StandardFonts } from 'pdf-lib'
import { parsePaperCode, qrPayload, stampPrintQrs, withPrintMark } from './paper-qr'

/** PDF giả: mỗi chứng từ bắt đầu bằng dấu ẩn trắng như bản in thật; chứng từ 1 dài 2 trang, chứng từ 2 một trang. */
async function sample() {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    for (const mark of ['TPQRMARK7X', null, 'TPQRMARK9X']) {
        const page = doc.addPage([595, 842])
        page.drawText('Noi dung chung tu', { x: 50, y: 780, size: 12, font })
        if (mark) page.drawText(mark, { x: 40, y: 820, size: 2, font, color: rgb(1, 1, 1) })
    }
    return Buffer.from(await doc.save())
}

/** Số lệnh vẽ trong nội dung trang — trang có QR nhiều hơn hẳn. */
async function drawOps(pdf: Buffer) {
    const doc = await PDFDocument.load(pdf)
    return doc.getPages().map((page) => {
        const contents = page.node.Contents()
        const streams = contents && 'asArray' in contents ? (contents as unknown as { asArray(): unknown[] }).asArray() : [contents]
        return streams.length
    })
}

describe('paper QR', () => {
    it('signs the print number so a guessed code is rejected, and accepts a typed number', () => {
        expect(parsePaperCode(qrPayload(123))).toEqual({ seq: 123, manual: false })
        expect(parsePaperCode(qrPayload(123).replace(':123:', ':124:'))).toBeNull()
        expect(parsePaperCode('#45')).toEqual({ seq: 45, manual: true })
        expect(parsePaperCode(' 45 ')).toEqual({ seq: 45, manual: true })
        expect(parsePaperCode('BH001')).toBeNull()
    })

    it('puts the hidden mark right after <body>', () => {
        expect(withPrintMark('<!doctype html><html><head></head><body class="a"><p>x</p></body></html>', 5)).toContain('<body class="a"><div style="height:0;overflow:visible;color:#fff;font-size:2px;line-height:0">TPQRMARK5X</div><p>x</p>')
    })

    it('stamps every page of each document and leaves unknown documents alone', async () => {
        const pdf = await sample()
        const before = await drawOps(pdf)
        // pdfjs (đọc dấu ẩn) chỉ có bản ESM, không chạy trong Jest: giả kết quả đọc — chứng từ 7 từ trang 1, 9 từ trang 3.
        const starts = async () => new Map([[7, 1], [9, 3]])
        const stamped = await stampPrintQrs(
            pdf,
            [
                { seq: 9, documentNo: 'BKGN_2026-11', version: 1, printNo: 1 },
                { seq: 7, documentNo: 'BH26110006THUYDUONG', version: 2, printNo: 3 },
                { seq: 8, documentNo: 'KHONG-CO', version: 1, printNo: 1 },
            ],
            starts,
        )
        const after = await drawOps(stamped)
        expect(after.every((count, index) => count > before[index])).toBe(true)
        expect(stamped.length).toBeGreaterThan(pdf.length)
    })

    it('returns the file unchanged when nothing was printed', async () => {
        const pdf = await sample()
        expect(await stampPrintQrs(pdf, [])).toBe(pdf)
    })
})
