import type { EasySignSlot } from 'src/infra/easysign/easysign-client'

/**
 * Ô ký trên bản in: mẫu HTML đặt hai dấu chữ ẩn (trắng, cỡ 2px) ở góc trên-trái và dưới-phải của ô.
 * Sau khi dựng PDF, đọc tọa độ hai dấu là ra khung chữ ký — không lệch khi mẫu in đổi bố cục hay
 * chứng từ dài sang trang sau. Có hai ô: của công ty (EasySign ký vào) và của khách (đặt sẵn một
 * trường chữ ký trống để khách bấm vào ký bằng Adobe/Foxit).
 */
export type SlotRole = 'COMPANY' | 'BUYER'
const MARKS: Record<SlotRole, [string, string]> = {
    COMPANY: ['TPSIGNSLOTTL', 'TPSIGNSLOTBR'],
    BUYER: ['TPBUYERSLOTTL', 'TPBUYERSLOTBR'],
}

export const SIGNATURE_SLOT_CSS = `
  .sign-slot { position: relative; width: 210px; height: 72px; margin: 6px auto 0; }
  .sign-slot .sign-mark { position: absolute; color: #fff; font-size: 2px; line-height: 2px; font-weight: normal; white-space: nowrap; }
  .sign-slot .sign-mark.tl { left: 0; top: 0; }
  .sign-slot .sign-mark.br { right: 0; bottom: 0; }`

export const signatureSlotHtml = (role: SlotRole = 'COMPANY') =>
    `<div class="sign-slot"><span class="sign-mark tl">${MARKS[role][0]}</span><span class="sign-mark br">${MARKS[role][1]}</span></div>`

/** Ô ký cho hai cột chữ ký: công ty ở cột `companySide`, khách ở cột còn lại. */
export function signatureSlots(companySide: 'LEFT' | 'RIGHT') {
    const company = signatureSlotHtml('COMPANY')
    const buyer = signatureSlotHtml('BUYER')
    return companySide === 'RIGHT' ? { left: buyer, right: company } : { left: company, right: buyer }
}

type Mark = { page: number; x: number; y: number; width: number; height: number }

export async function findSignatureSlots(pdf: Buffer): Promise<{ company: EasySignSlot | null; buyer: EasySignSlot | null }> {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const doc = await pdfjs.getDocument({
        data: new Uint8Array(pdf),
        isEvalSupported: false,
        disableFontFace: true,
        useSystemFonts: false,
        verbosity: 0,
    }).promise
    const found = new Map<string, Mark>()
    try {
        for (let page = 1; page <= doc.numPages; page++) {
            const content = await (await doc.getPage(page)).getTextContent()
            for (const item of content.items) {
                if (!('str' in item) || !item.str) continue
                for (const mark of [...MARKS.COMPANY, ...MARKS.BUYER]) {
                    if (item.str.includes(mark)) {
                        found.set(mark, { page, x: item.transform[4], y: item.transform[5], width: item.width, height: item.height })
                    }
                }
            }
        }
    } finally {
        await doc.destroy()
    }
    const slot = (role: SlotRole): EasySignSlot | null => {
        const topLeft = found.get(MARKS[role][0])
        const bottomRight = found.get(MARKS[role][1])
        if (!topLeft || !bottomRight) return null
        if (topLeft.page !== bottomRight.page) throw new Error('Ô ký số bị ngắt sang hai trang.')
        const width = bottomRight.x + bottomRight.width - topLeft.x
        const height = topLeft.y + topLeft.height - bottomRight.y
        if (width < 40 || height < 20) throw new Error('Ô ký số quá nhỏ.')
        return { page: topLeft.page, x: topLeft.x, y: bottomRight.y, width, height }
    }
    return { company: slot('COMPANY'), buyer: slot('BUYER') }
}

export async function findSignatureSlot(pdf: Buffer): Promise<EasySignSlot> {
    const { company } = await findSignatureSlots(pdf)
    if (!company) throw new Error('Mẫu in không có ô ký số.')
    return company
}
