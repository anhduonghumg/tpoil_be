import { PDFArray, PDFDict, PDFDocument, PDFName, PDFObject, PDFRawStream, PDFRef, PDFStream } from 'pdf-lib'

/** Khóa catalog được đổi khi ký: thêm form chữ ký, dữ liệu kiểm tra dài hạn (DSS/LTV), quyền, phiên bản. */
const CATALOG_ALLOWED = new Set(['AcroForm', 'DSS', 'Perms', 'Extensions', 'Metadata', 'Version'])
const ACROFORM_ALLOWED = new Set(['Fields', 'SigFlags', 'DR', 'DA', 'NeedAppearances'])
const SKIP_TYPES = new Set(['XRef', 'ObjStm'])

const name = (dict: PDFDict | undefined, key: string) => dict?.get(PDFName.of(key))?.toString()

function typeOf(obj: PDFObject | undefined) {
    const dict = obj instanceof PDFDict ? obj : obj instanceof PDFStream ? obj.dict : undefined
    return name(dict, 'Type')?.replace('/', '')
}

function serialize(obj: PDFObject | undefined): string {
    if (!obj) return ''
    if (obj instanceof PDFRawStream) return `${obj.dict.toString()}#${Buffer.from(obj.contents).toString('base64')}`
    return obj.toString()
}

function withoutKeys(dict: PDFDict, skip: Set<string>) {
    return dict
        .entries()
        .filter(([key]) => !skip.has(key.decodeText()))
        .map(([key, value]) => `${key.toString()} ${value.toString()}`)
        .sort()
        .join('\n')
}

function refsOf(doc: PDFDocument, value: PDFObject | undefined): string[] {
    const array = value instanceof PDFRef ? doc.context.lookup(value) : value
    if (!(array instanceof PDFArray)) return []
    return array.asArray().map((item) => item.toString())
}

/** Ô ký: Widget mà trường (chính nó hoặc cha) có FT /Sig. */
function isSignatureWidget(doc: PDFDocument, ref: string) {
    const dict = doc.context.lookup(PDFRef.of(Number(ref.split(' ')[0]), Number(ref.split(' ')[1])))
    if (!(dict instanceof PDFDict)) return false
    if (name(dict, 'Subtype') !== '/Widget') return false
    if (name(dict, 'FT') === '/Sig') return true
    const parent = dict.lookup(PDFName.of('Parent'))
    return parent instanceof PDFDict && name(parent, 'FT') === '/Sig'
}

function isSignatureField(doc: PDFDocument, ref: string) {
    const dict = doc.context.lookup(PDFRef.of(Number(ref.split(' ')[0]), Number(ref.split(' ')[1])))
    return dict instanceof PDFDict && name(dict, 'FT') === '/Sig'
}

/**
 * Bản khách gửi lại = bản bên bán + phần nối thêm. Phần nối thêm có thể "đè" đối tượng cũ (VD thay
 * nội dung trang), nên so từng đối tượng của bản bên bán với phiên bản mới nhất trong file khách:
 * chỉ được thêm chữ ký / ô ký, không được đổi trang, nội dung, phông, chú thích khác.
 * Ném lỗi (câu tiếng Việt) nếu có thay đổi ngoài phạm vi ký.
 */
export async function checkOnlySignaturesAdded(before: Buffer, after: Buffer): Promise<void> {
    let a: PDFDocument
    let b: PDFDocument
    try {
        a = await PDFDocument.load(before, { updateMetadata: false })
        b = await PDFDocument.load(after, { updateMetadata: false })
    } catch {
        throw new Error('Không đọc được cấu trúc PDF khách gửi.')
    }

    const pagesA = a.getPages().map((p) => p.ref.toString())
    const pagesB = b.getPages().map((p) => p.ref.toString())
    if (pagesA.length !== pagesB.length || pagesA.some((ref, i) => ref !== pagesB[i])) {
        throw new Error('Số trang hoặc thứ tự trang đã bị thay đổi.')
    }

    const catalogRef = a.context.trailerInfo.Root?.toString()
    const infoRef = a.context.trailerInfo.Info?.toString()
    const acroValue = a.catalog.get(PDFName.of('AcroForm'))
    const acroRef = acroValue instanceof PDFRef ? acroValue.toString() : undefined
    const pageSet = new Set(pagesA)
    const annotArrays = new Set(
        a
            .getPages()
            .map((p) => p.node.get(PDFName.of('Annots')))
            .filter((v): v is PDFRef => v instanceof PDFRef)
            .map((v) => v.toString()),
    )
    const fieldsValue = (acroValue instanceof PDFRef ? a.context.lookup(acroValue) : acroValue) as PDFDict | undefined
    const fieldsRef = fieldsValue instanceof PDFDict ? fieldsValue.get(PDFName.of('Fields')) : undefined
    const fieldsArrayRef = fieldsRef instanceof PDFRef ? fieldsRef.toString() : undefined

    const superset = (oldRefs: string[], newRefs: string[]) => oldRefs.every((r) => newRefs.includes(r))

    for (const [ref, objA] of a.context.enumerateIndirectObjects()) {
        const key = ref.toString()
        if (SKIP_TYPES.has(typeOf(objA) ?? '')) continue
        const objB = b.context.lookup(ref)
        if (serialize(objA) === serialize(objB)) continue
        if (!objB) throw new Error('Một phần nội dung của bản công ty gửi đã bị xóa.')

        if (key === infoRef) continue
        if (key === catalogRef && objA instanceof PDFDict && objB instanceof PDFDict) {
            if (withoutKeys(objA, CATALOG_ALLOWED) === withoutKeys(objB, CATALOG_ALLOWED)) continue
            throw new Error('Cấu trúc tài liệu đã bị thay đổi ngoài phần chữ ký.')
        }
        if (key === acroRef && objA instanceof PDFDict && objB instanceof PDFDict) {
            if (withoutKeys(objA, ACROFORM_ALLOWED) === withoutKeys(objB, ACROFORM_ALLOWED)) continue
            throw new Error('Form của tài liệu đã bị thay đổi ngoài phần chữ ký.')
        }
        if (pageSet.has(key) && objA instanceof PDFDict && objB instanceof PDFDict) {
            if (withoutKeys(objA, new Set(['Annots'])) === withoutKeys(objB, new Set(['Annots']))) continue
            throw new Error('Nội dung trang đã bị thay đổi sau khi công ty ký.')
        }
        if ((annotArrays.has(key) || key === fieldsArrayRef) && objA instanceof PDFArray && objB instanceof PDFArray) {
            if (superset(refsOf(a, objA), refsOf(b, objB))) continue
            throw new Error('Chú thích hoặc trường của bản công ty gửi đã bị gỡ.')
        }
        // Ô ký trống đặt sẵn cho bên mua: được điền chữ ký (V) và hình (AP).
        if (objA instanceof PDFDict && objB instanceof PDFDict && name(objA, 'FT') === '/Sig' && !objA.has(PDFName.of('V'))) {
            if (name(objB, 'FT') === '/Sig') continue
        }
        throw new Error(`Tài liệu đã bị sửa sau khi công ty ký (${typeOf(objA) ?? 'đối tượng'} ${key}).`)
    }

    // Chú thích mới trên trang chỉ được là ô ký — ghi chú, chữ, hình đè lên trang đều bị loại.
    for (let i = 0; i < pagesA.length; i++) {
        const oldAnnots = refsOf(a, a.getPage(i).node.get(PDFName.of('Annots')))
        const newAnnots = refsOf(b, b.getPage(i).node.get(PDFName.of('Annots')))
        if (!superset(oldAnnots, newAnnots)) throw new Error('Chú thích của bản công ty gửi đã bị gỡ.')
        for (const ref of newAnnots.filter((r) => !oldAnnots.includes(r))) {
            if (!isSignatureWidget(b, ref)) throw new Error(`Trang ${i + 1} có thêm chú thích/nội dung không phải ô ký.`)
        }
    }
    const acroB = b.catalog.lookup(PDFName.of('AcroForm'))
    if (acroB instanceof PDFDict) {
        const oldFields = fieldsValue instanceof PDFDict ? refsOf(a, fieldsValue.get(PDFName.of('Fields'))) : []
        for (const ref of refsOf(b, acroB.get(PDFName.of('Fields'))).filter((r) => !oldFields.includes(r))) {
            if (!isSignatureField(b, ref)) throw new Error('Tài liệu có thêm trường nhập liệu không phải ô ký.')
        }
    }
}
