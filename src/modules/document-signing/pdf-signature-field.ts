import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib'
import type { EasySignSlot } from 'src/infra/easysign/easysign-client'

export const BUYER_FIELD_NAME = 'KhachHangKy'

/**
 * Đặt sẵn một trường chữ ký trống ở ô của khách. Khách mở PDF bằng Adobe / Foxit / phần mềm của nhà
 * cung cấp chứng thư chỉ việc bấm vào ô để ký, đúng chỗ, không phải tự kéo vị trí.
 * Làm TRƯỚC khi công ty ký: thêm sau sẽ là một lần sửa tài liệu đã ký.
 */
export async function addEmptySignatureField(pdf: Buffer, slot: EasySignSlot, name = BUYER_FIELD_NAME): Promise<Buffer> {
    const doc = await PDFDocument.load(pdf, { updateMetadata: false })
    const page = doc.getPage(slot.page - 1)
    const context = doc.context
    const widgetRef = context.register(
        context.obj({
            Type: 'Annot',
            Subtype: 'Widget',
            FT: 'Sig',
            T: PDFString.of(name),
            Rect: [slot.x, slot.y, slot.x + slot.width, slot.y + slot.height],
            F: 4,
            P: page.ref,
        }),
    )
    page.node.addAnnot(widgetRef)

    let acroForm = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict)
    if (!acroForm) {
        acroForm = context.obj({ Fields: [] })
        doc.catalog.set(PDFName.of('AcroForm'), context.register(acroForm))
    }
    let fields = acroForm.lookupMaybe(PDFName.of('Fields'), PDFArray)
    if (!fields) {
        fields = context.obj([])
        acroForm.set(PDFName.of('Fields'), fields)
    }
    fields.push(widgetRef)
    return Buffer.from(await doc.save({ useObjectStreams: false }))
}
