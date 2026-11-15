import { extractOrderMentions, orderMentioned } from './order-code'
import { plainText } from './bank-counterparty-recognizer.service'

const hit = (description: string, orderNo: string) => orderMentioned(orderNo, extractOrderMentions(plainText(description)))

describe('order-code', () => {
    it('đuôi mã NCC khác đơn → không khớp', () => {
        expect(hit('THIEN PHUC THANH TOAN TE2026110003-ANHPHATPETRO', 'TE2026110003-HAILINH')).toBe(false)
        expect(hit('THIEN PHUC THANH TOAN TE2026110003-ANHPHATPETRO', 'TE2026110003-ANHPHATPETRO')).toBe(true)
    })

    it('đuôi dính liền, bị cắt hoặc dính thêm chữ vẫn khớp', () => {
        expect(hit('TT TE2026110003ANHPHATPETRO', 'TE2026110003-ANHPHATPETRO')).toBe(true)
        expect(hit('TT TE2026110003-ANHPHAT', 'TE2026110003-ANHPHATPETRO')).toBe(true)
        expect(hit('THEO DH TM260900033TOANCAU331', 'TM260900033TOANCAU')).toBe(true)
        expect(hit('THEO DH TM260900033TOANCAU331', 'TM260900033HAILINH')).toBe(false)
    })

    it('chỉ có phần số thì khớp theo số; số thiếu chữ số không khớp', () => {
        expect(hit('THANH TOAN DH TM260900033 TOANCAU', 'TM260900033TOANCAU')).toBe(true)
        expect(hit('THANH TOAN TE2026110003', 'TE2026110003-HAILINH')).toBe(true)
        expect(hit('THANH TOAN TE202611000', 'TE2026110003-HAILINH')).toBe(false)
    })
})
