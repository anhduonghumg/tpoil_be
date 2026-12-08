import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkSignedPdf, commonName } from './pdf-signature-check'

/**
 * Bản ký thật lấy từ EasySign demo (05/12/2026) trên một trang PDF tự tạo. Chữ ký này có DigestInfo
 * thiếu tham số NULL — đúng dạng mà crypto.verify của Node từ chối — nên test giữ được chỗ xử lý riêng.
 */
const fixture = (name: string) => readFileSync(join(__dirname, '__fixtures__', name))
const unsigned = fixture('easysign-demo-unsigned.pdf')
const signed = fixture('easysign-demo-signed.pdf')
const DEMO_SERIAL = '540110beffa622f3ca84bd2f93f0122c'

describe('checkSignedPdf', () => {
    it('accepts the EasySign signature and reports the signer', () => {
        const info = checkSignedPdf(unsigned, signed, DEMO_SERIAL.toUpperCase())
        expect(info.serial.toLowerCase()).toBe(DEMO_SERIAL)
        expect(info.digestAlgorithm).toBe('SHA256')
        expect(commonName(info.subject)).toBe('Nguyen Van Test')
        expect(info.signingTime).not.toBeNull()
    })

    it('rejects a signature made with another certificate', () => {
        expect(() => checkSignedPdf(unsigned, signed, 'abcdef0123456789')).toThrow('chứng thư khác')
    })

    it('rejects when the original bytes were changed', () => {
        const tampered = Buffer.from(signed)
        tampered[200] = tampered[200] === 0x41 ? 0x42 : 0x41
        expect(() => checkSignedPdf(unsigned, tampered, DEMO_SERIAL)).toThrow('không giữ nguyên')
    })

    it('rejects when the signed region was changed after signing', () => {
        const original = Buffer.from(unsigned)
        const tampered = Buffer.from(signed)
        // Đổi một byte trong phần nối thêm (ngoài bản gốc, ngoài ô chữ ký) → mã băm không khớp.
        const at = tampered.length - 20
        tampered[at] = tampered[at] === 0x20 ? 0x0a : 0x20
        expect(() => checkSignedPdf(original, tampered, DEMO_SERIAL)).toThrow()
    })

    it('rejects content appended after the signature', () => {
        const extended = Buffer.concat([signed, Buffer.from('\n%%EOF\n')])
        expect(() => checkSignedPdf(unsigned, extended, DEMO_SERIAL)).toThrow('ByteRange')
    })

    it('rejects a PDF without a new signature', () => {
        expect(() => checkSignedPdf(unsigned, Buffer.concat([unsigned, Buffer.from('\n')]), DEMO_SERIAL)).toThrow('0 chữ ký mới')
    })
})
