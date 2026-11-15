import { termFileName } from './purchase-term-files.service'

describe('termFileName', () => {
    const at = new Date('2026-11-08T18:30:00Z') // 09/11/2026 giờ VN

    it('đặt tên theo mã hồ sơ, số mục, tên mục, ngày giờ VN', () => {
        expect(termFileName({ orderNo: 'TE2026110002-APP', itemNo: 1, originalName: 'Phụ lục HĐ.PDF', at, seq: 1 })).toBe('TE2026110002_01_PhuLucHD_20261109.pdf')
    })

    it('file thứ hai cùng mục thêm số thứ tự', () => {
        expect(termFileName({ orderNo: 'TE2026110002-APP', itemNo: 10, originalName: 'scan.jpg', at, seq: 2 })).toBe('TE2026110002_10_BBGiaoNhanKho_20261109_2.jpg')
    })

    it('mã hồ sơ không có gạch nối thì dùng nguyên mã', () => {
        expect(termFileName({ orderNo: 'TE2026110002', itemNo: 15, originalName: 'qt.docx', at, seq: 1 })).toBe('TE2026110002_15_BBQuyetToan_20261109.docx')
    })
})
