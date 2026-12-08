import { explainMailError, moitAttachmentName, moitEmailSubject } from './price-bulletin-moit-mail.service'

describe('Giải thích lỗi gửi mail', () => {
    it('sai mật khẩu', () => {
        const r = explainMailError({ code: 'EAUTH', responseCode: 535, response: '535 Incorrect authentication data' })
        expect(r.message).toContain('đăng nhập thất bại')
        expect(r.server).toBe('535 Incorrect authentication data')
    })
    it('không kết nối được máy chủ', () => {
        expect(explainMailError({ code: 'ETIMEDOUT', message: 'Connection timeout' }).message).toContain('Không kết nối được')
        expect(explainMailError({ code: 'ESOCKET', message: 'connect ECONNREFUSED 1.2.3.4:465' }).message).toContain('Không kết nối được')
    })
    it('bị từ chối người nhận / tạm từ chối / lỗi lạ', () => {
        expect(explainMailError({ code: 'EENVELOPE', responseCode: 550, response: '550 No such user' }).message).toContain('từ chối thư')
        expect(explainMailError({ responseCode: 451, response: '451 Try again later' }).message).toContain('tạm từ chối')
        expect(explainMailError(new Error('lạ')).message).toBe('Gửi mail thất bại.')
    })
})

// 00:00 ngày 10/09/2026 giờ Việt Nam = 17:00 UTC ngày 09/09 — máy chủ chạy UTC vẫn phải ra ngày 10.
const EFFECTIVE = new Date('2026-09-09T17:00:00Z')

describe('Gửi quyết định giá tới Bộ Công Thương', () => {
    it('tiêu đề đúng mẫu công ty vẫn gửi, ngày theo giờ Việt Nam', () => {
        expect(moitEmailSubject(EFFECTIVE)).toBe('CTY TNHH Vận Tải & TM Xăng dầu Thiên Phúc Gửi Quyết định điều chỉnh giá bán lẻ XD ngày 10/09/2026')
    })

    it('tên file theo số quyết định, ký tự cấm trong tên file đổi thành dấu chấm', () => {
        expect(moitAttachmentName('09.2026/TP', EFFECTIVE)).toBe('09.2026.TP. QĐ ĐC GIÁ 10.09.2026.pdf')
        expect(moitAttachmentName('09.2026.TP.', EFFECTIVE)).toBe('09.2026.TP. QĐ ĐC GIÁ 10.09.2026.pdf')
    })

    it('chưa có số quyết định thì chỉ còn phần ngày', () => {
        expect(moitAttachmentName(null, EFFECTIVE)).toBe('QĐ ĐC GIÁ 10.09.2026.pdf')
        expect(moitAttachmentName('  ', EFFECTIVE)).toBe('QĐ ĐC GIÁ 10.09.2026.pdf')
    })
})
