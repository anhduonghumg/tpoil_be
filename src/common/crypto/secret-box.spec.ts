import { decryptSecret, encryptSecret } from './secret-box'

describe('Mã hóa bí mật cài đặt', () => {
    const env = { ...process.env }
    beforeEach(() => {
        process.env.SETTINGS_SECRET = 'khoa-thu-nghiem'
    })
    afterAll(() => {
        process.env = env
    })

    it('mã hóa rồi giải mã ra đúng; bản lưu không chứa mật khẩu gốc, mỗi lần mã hóa khác nhau', () => {
        const a = encryptSecret('Mat@khau 123')
        const b = encryptSecret('Mat@khau 123')
        expect(a).not.toContain('Mat@khau')
        expect(a).not.toBe(b)
        expect(decryptSecret(a)).toBe('Mat@khau 123')
    })

    it('đổi khóa hoặc dữ liệu hỏng thì trả null để báo nhập lại, không ném lỗi', () => {
        const sealed = encryptSecret('abc')
        process.env.SETTINGS_SECRET = 'khoa-khac'
        expect(decryptSecret(sealed)).toBeNull()
        expect(decryptSecret('rac')).toBeNull()
        expect(decryptSecret(null)).toBeNull()
    })
})
