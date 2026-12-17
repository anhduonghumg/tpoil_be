import { checkParent, validateRecord } from './validation'

describe('Kho hồ sơ', () => {
    it('chỉ chấp nhận đúng thứ tự các cấp kho', () => {
        const levels = ['warehouse', 'rack', 'level', 'box', 'book']
        levels.forEach((kind, i) => expect(checkParent(kind, levels[i - 1])).toBe(kind))
        expect(() => checkParent('rack', 'book')).toThrow()
        expect(() => checkParent('warehouse', 'warehouse')).toThrow()
        expect(() => checkParent('book', 'level')).toThrow()
        expect(() => checkParent('unknown')).toThrow()
    })

    const row = {
        title: ' HFC ',
        department: 'Mua hàng',
        category: 'TERM',
        placeId: '00000000-0000-0000-0000-000000000001',
        position: '01',
        links: [],
        documents: ['Hợp đồng', 'Phụ lục'],
    }
    it('giữ nguyên STT và các tài liệu chung bộ', () => {
        const { data } = validateRecord(row)
        expect(data).toMatchObject({ position: '01', title: 'HFC', documents: row.documents })
    })
    it.each([{ year: 0 }, { department: '' }, { position: '  ' }, { links: [{}] }, { placeId: 'Q1' }])(
        'từ chối thông tin sai %j',
        (change) => expect(() => validateRecord({ ...row, ...change })).toThrow(),
    )
})
