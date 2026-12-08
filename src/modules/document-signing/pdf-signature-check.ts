import { createHash, publicDecrypt, constants, verify as cryptoVerify, X509Certificate } from 'node:crypto'
import * as asn1js from 'asn1js'
import { Certificate, ContentInfo, IssuerAndSerialNumber, SignedData } from 'pkijs'

export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

const DIGESTS: Record<string, string> = {
    '2.16.840.1.101.3.4.2.1': 'sha256',
    '2.16.840.1.101.3.4.2.2': 'sha384',
    '2.16.840.1.101.3.4.2.3': 'sha512',
}
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2'
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4'
const OID_SIGNING_TIME = '1.2.840.113549.1.9.5'

export type SignedCertificateInfo = {
    subject: string
    issuer: string
    serial: string
    fingerprintSha256: string
    validFrom: string
    validTo: string
    digestAlgorithm: string
    signingTime: string | null
    taxCode: string | null
}

/** Một chữ ký trong PDF: vị trí ByteRange trong file. */
export type PdfSignatureRange = {
    /** Vị trí chuỗi /ByteRange trong file. */
    offset: number
    firstLen: number
    secondStart: number
    secondLen: number
}

export type VerifiedPdfSignature = {
    range: PdfSignatureRange
    /** Byte cuối cùng chữ ký này phủ tới (= cuối bản sửa đổi chứa chữ ký). */
    coveredEnd: number
    info: SignedCertificateInfo
    signer: X509Certificate
    /** Các chứng thư đính kèm trong chữ ký (thường có cả chứng thư trung gian). */
    certificates: X509Certificate[]
}

const toArrayBuffer = (bytes: Uint8Array) => Uint8Array.from(bytes).buffer
export const normalizeSerial = (serial: string) => serial.replace(/[^0-9a-f]/gi, '').replace(/^0+/, '').toLowerCase()

/** Mã số thuế trong chứng thư Việt Nam: UID=MST:0101234567 (chi nhánh kèm -xxx). */
export function taxCodeOf(subject: string): string | null {
    const match = /MST:\s*([0-9][0-9-]{6,15})/i.exec(subject)
    return match ? match[1].replace(/-+$/, '') : null
}

/** So mã số thuế bỏ qua dấu gạch / khoảng trắng. */
export const sameTaxCode = (a?: string | null, b?: string | null) =>
    !!a && !!b && a.replace(/[^0-9]/g, '') === b.replace(/[^0-9]/g, '')

export function listSignatureRanges(pdf: Buffer): PdfSignatureRange[] {
    const text = pdf.toString('latin1')
    return [...text.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)].map((m) => {
        const [start, firstLen, secondStart, secondLen] = m.slice(1).map(Number)
        if (start !== 0) throw new Error('Vùng ký (ByteRange) không bắt đầu từ đầu file.')
        return { offset: m.index ?? 0, firstLen, secondStart, secondLen }
    })
}

/**
 * Kiểm tra mật mã một chữ ký PDF: ByteRange hợp lệ, messageDigest = mã băm phần được ký,
 * chữ ký RSA/ECDSA trên signedAttrs đúng với chứng thư người ký.
 *
 * Phần RSA tự giải mã rồi so mã băm vì EasySign (và vài công cụ khác) đóng gói DigestInfo thiếu
 * tham số NULL — RFC 4055 cho phép, nhưng `crypto.verify` của Node từ chối.
 */
export function verifyPdfSignature(pdf: Buffer, range: PdfSignatureRange): VerifiedPdfSignature {
    const { firstLen, secondStart, secondLen } = range
    const coveredEnd = secondStart + secondLen
    if (secondStart <= firstLen || coveredEnd > pdf.length || pdf[firstLen] !== 0x3c || pdf[secondStart - 1] !== 0x3e) {
        throw new Error('Vùng ký (ByteRange) không hợp lệ.')
    }
    const covered = Buffer.concat([pdf.subarray(0, firstLen), pdf.subarray(secondStart, coveredEnd)])
    const cms = Buffer.from(pdf.toString('latin1', firstLen + 1, secondStart - 1), 'hex')

    const parsed = asn1js.fromBER(toArrayBuffer(cms))
    if (parsed.offset === -1) throw new Error('Không đọc được chữ ký trong PDF.')
    const info = new ContentInfo({ schema: parsed.result })
    if (info.contentType !== OID_SIGNED_DATA) throw new Error('Chữ ký không phải dạng SignedData.')
    const signedData = new SignedData({ schema: info.content })
    if (signedData.signerInfos.length !== 1) throw new Error('Chữ ký phải có đúng một người ký.')
    const signerInfo = signedData.signerInfos[0]

    const digestName = DIGESTS[signerInfo.digestAlgorithm.algorithmId]
    if (!digestName) throw new Error('Thuật toán băm của chữ ký yếu hơn SHA-256.')
    const attrs = signerInfo.signedAttrs?.attributes ?? []
    const digestAttr = attrs.find((a) => a.type === OID_MESSAGE_DIGEST)?.values[0] as asn1js.OctetString | undefined
    if (!digestAttr) throw new Error('Chữ ký thiếu messageDigest.')
    if (!Buffer.from(digestAttr.valueBlock.valueHexView).equals(createHash(digestName).update(covered).digest())) {
        throw new Error('Mã băm trong chữ ký không khớp nội dung PDF.')
    }

    const pkiCerts = (signedData.certificates ?? []).filter((c): c is Certificate => c instanceof Certificate)
    const sid = signerInfo.sid
    const signerCert = pkiCerts.find(
        (c) => !(sid instanceof IssuerAndSerialNumber) || (c.serialNumber.isEqual(sid.serialNumber) && c.issuer.isEqual(sid.issuer)),
    )
    if (!signerCert) throw new Error('Chữ ký không kèm chứng thư người ký.')
    const toX509 = (c: Certificate) => new X509Certificate(Buffer.from(c.toSchema().toBER(false)))
    const signer = toX509(signerCert)

    // signedAttrs được ký dưới dạng SET (tag 0x31), không phải [0] IMPLICIT như khi nằm trong CMS.
    const signedAttrsDer = Buffer.from(signerInfo.signedAttrs!.encodedValue)
    signedAttrsDer[0] = 0x31
    const signature = Buffer.from(signerInfo.signature.valueBlock.valueHexView)
    const attrsDigest = createHash(digestName).update(signedAttrsDer).digest()
    let valid: boolean
    if (signer.publicKey.asymmetricKeyType === 'rsa') {
        let decrypted: Buffer
        try {
            decrypted = publicDecrypt({ key: signer.publicKey, padding: constants.RSA_PKCS1_PADDING }, signature)
        } catch {
            throw new Error('Chữ ký số không hợp lệ.')
        }
        const digestInfo = asn1js.fromBER(toArrayBuffer(decrypted))
        const seq = digestInfo.result as asn1js.Sequence
        const algorithm = (seq.valueBlock?.value?.[0] as asn1js.Sequence | undefined)?.valueBlock?.value?.[0] as
            | asn1js.ObjectIdentifier
            | undefined
        const digest = seq.valueBlock?.value?.[1] as asn1js.OctetString | undefined
        valid =
            digestInfo.offset === decrypted.length &&
            algorithm?.valueBlock.toString() === signerInfo.digestAlgorithm.algorithmId &&
            !!digest &&
            Buffer.from(digest.valueBlock.valueHexView).equals(attrsDigest)
    } else {
        valid = cryptoVerify(digestName, signedAttrsDer, { key: signer.publicKey, dsaEncoding: 'der' }, signature)
    }
    if (!valid) throw new Error('Chữ ký số không hợp lệ.')

    const timeAttr = attrs.find((a) => a.type === OID_SIGNING_TIME)?.values[0] as asn1js.UTCTime | undefined
    const signingTime = timeAttr?.toDate?.()
    return {
        range,
        coveredEnd,
        signer,
        certificates: pkiCerts.map(toX509),
        info: {
            subject: signer.subject,
            issuer: signer.issuer,
            serial: signer.serialNumber,
            fingerprintSha256: signer.fingerprint256.replace(/:/g, '').toLowerCase(),
            validFrom: new Date(signer.validFrom).toISOString(),
            validTo: new Date(signer.validTo).toISOString(),
            digestAlgorithm: digestName.toUpperCase(),
            signingTime: signingTime && !Number.isNaN(signingTime.getTime()) ? signingTime.toISOString() : null,
            taxCode: taxCodeOf(signer.subject),
        },
    }
}

/**
 * Bản EasySign ký (bên bán): bắt đầu đúng bằng PDF gửi đi, đúng một chữ ký mới phủ tới cuối file,
 * chữ ký hợp lệ và đúng chứng thư đã chọn.
 */
export function checkSignedPdf(unsigned: Buffer, signed: Buffer, expectedSerial: string): SignedCertificateInfo {
    if (signed.length <= unsigned.length || !signed.subarray(0, unsigned.length).equals(unsigned)) {
        throw new Error('PDF đã ký không giữ nguyên nội dung bản gốc.')
    }
    const ranges = listSignatureRanges(signed).filter((r) => r.offset >= unsigned.length)
    if (ranges.length !== 1) throw new Error(`PDF đã ký có ${ranges.length} chữ ký mới (cần đúng 1).`)
    const range = ranges[0]
    if (range.firstLen < unsigned.length || range.secondStart + range.secondLen !== signed.length) {
        throw new Error('Vùng ký (ByteRange) không phủ toàn bộ tài liệu.')
    }
    const verified = verifyPdfSignature(signed, range)
    if (normalizeSerial(verified.info.serial) !== normalizeSerial(expectedSerial)) {
        throw new Error('PDF được ký bằng chứng thư khác với chứng thư đã chọn.')
    }
    return verified.info
}

/** Thông tin chứng thư DER — dùng khi khai báo chứng thư (EasySign trả base64 DER). */
export function describeCertificate(der: Buffer) {
    const x509 = new X509Certificate(der)
    return {
        subject: x509.subject,
        issuer: x509.issuer,
        serial: x509.serialNumber,
        validFrom: new Date(x509.validFrom),
        validTo: new Date(x509.validTo),
    }
}

/** "CN=Nguyen Van A\nO=..." → tên hiển thị gọn (CN). */
export function commonName(dn: string) {
    const line = dn.split(/\n|,(?=\s*[A-Z]+=)/).find((part) => part.trim().startsWith('CN='))
    return line ? line.trim().slice(3) : dn
}
