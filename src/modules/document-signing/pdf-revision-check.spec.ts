import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PDFArray, PDFDocument, PDFName } from 'pdf-lib'
import { checkOnlySignaturesAdded } from './pdf-revision-check'
import { listSignatureRanges, verifyPdfSignature } from './pdf-signature-check'

/**
 * seller = bản EasySign demo ký (bên bán); buyer = chính file đó được ký thêm một lần (giống khách ký
 * bằng phần mềm của họ: nối thêm, giữ nguyên bản cũ). Các bản "gian lận" nối thêm đối tượng đè lên.
 */
const fixture = (name: string) => readFileSync(join(__dirname, '__fixtures__', name))
const seller = fixture('easysign-demo-signed.pdf')
const buyer = fixture('easysign-demo-buyer-signed.pdf')

async function pageInfo(pdf: Buffer) {
    const doc = await PDFDocument.load(pdf, { updateMetadata: false })
    const page = doc.getPage(0)
    const value = page.node.get(PDFName.of('Contents'))
    // /Contents có thể là một tham chiếu hoặc mảng tham chiếu — lấy luồng nội dung đầu tiên.
    const contents = (value instanceof PDFArray ? value.get(0) : value)!.toString()
    return { doc, page, contents }
}

const append = (pdf: Buffer, text: string) => Buffer.concat([pdf, Buffer.from(`\n${text}\n%%EOF\n`, 'latin1')])

describe('checkOnlySignaturesAdded', () => {
    it('accepts a file that only adds a signature', async () => {
        await expect(checkOnlySignaturesAdded(seller, buyer)).resolves.toBeUndefined()
        const ranges = listSignatureRanges(buyer).filter((r) => r.offset >= seller.length)
        expect(ranges).toHaveLength(1)
        expect(verifyPdfSignature(buyer, ranges[0]).info.taxCode).toBe('11223344')
    })

    it('rejects replacing the page content after signing', async () => {
        const { contents } = await pageInfo(buyer)
        const [num, gen] = contents.split(' ')
        const body = 'BT /F1 24 Tf 50 700 Td (DA SUA GIA) Tj ET'
        const tampered = append(buyer, `${num} ${gen} obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj`)
        await expect(checkOnlySignaturesAdded(seller, tampered)).rejects.toThrow('Tài liệu đã bị sửa')
    })

    it('rejects an annotation drawn over the page', async () => {
        const { doc, page } = await pageInfo(buyer)
        const pageRef = page.ref
        const annotNum = doc.context.largestObjectNumber + 1
        const pageDict = page.node.toString().replace(/\/Annots\s*\[([^\]]*)\]/, `/Annots [$1 ${annotNum} 0 R]`)
        const tampered = append(
            buyer,
            `${annotNum} 0 obj\n<< /Type /Annot /Subtype /FreeText /Rect [50 600 300 650] /Contents (Gia moi 10.000) /DA (/Helv 12 Tf) >>\nendobj\n` +
                `${pageRef.objectNumber} ${pageRef.generationNumber} obj\n${pageDict}\nendobj`,
        )
        await expect(checkOnlySignaturesAdded(seller, tampered)).rejects.toThrow('không phải ô ký')
    })

    it('rejects removing pages', async () => {
        const doc = await PDFDocument.create()
        doc.addPage()
        doc.addPage()
        const twoPages = Buffer.from(await doc.save({ useObjectStreams: false }))
        const onePage = await PDFDocument.load(twoPages)
        onePage.removePage(1)
        await expect(checkOnlySignaturesAdded(twoPages, Buffer.from(await onePage.save({ useObjectStreams: false })))).rejects.toThrow(
            'Số trang',
        )
    })
})
