import { buildReleaseGroups, formatReleaseQty, RELEASE_SEPARATOR, type ReleaseTrip } from './ncc-release-list.service'

const HL = { id: 'w1', code: 'HLHP', name: 'Kho Hải Linh HP' }
const DV = { id: 'w2', code: 'DV', name: 'Đình Vũ' }
let seq = 0
const trip = (patch: Partial<ReleaseTrip>): ReleaseTrip => ({
    sourceType: 'ORDER',
    sourceId: `o${++seq}`,
    salesOrderId: `o${seq}`,
    docNo: `BH-${seq}`,
    customerName: 'Khách',
    status: 'PENDING_REVIEW',
    approved: false,
    warehouse: HL,
    plate: '36C-33025',
    driver: 'Nguyễn Văn Chức',
    items: [{ productName: 'Xăng E10 RON95-III', qty: 8394 }],
    createdAt: new Date(2026, 11, 15, 8, seq),
    ...patch,
})

describe('buildReleaseGroups', () => {
    it('dựng đoạn chữ đúng mẫu: tên công ty, ngày, từng đơn có gạch ngăn', () => {
        const [group] = buildReleaseGroups(
            [trip({ items: [{ productName: 'Xăng E10 RON95-III', qty: 8394 }, { productName: 'Dầu Diezen 0.05S', qty: 14529 }] }),
                trip({ plate: '36RM-00763', driver: 'Vũ Đức Phong', items: [{ productName: 'Xăng E10 RON95-III', qty: 18003 }] })],
            '2026-12-15',
            'Cty Thiên Phúc',
        )
        expect(group.text).toBe([
            'Cty Thiên Phúc', '15/12/2026', '',
            'Đơn 1', 'BKS: 36C-33025', 'Lái xe: Nguyễn Văn Chức', 'Xăng E10 RON95-III: 8.394', 'Dầu Diezen 0.05S: 14.529', 'Kho Hải Linh HP', RELEASE_SEPARATOR,
            'Đơn 2', 'BKS: 36RM-00763', 'Lái xe: Vũ Đức Phong', 'Xăng E10 RON95-III: 18.003', 'Kho Hải Linh HP', RELEASE_SEPARATOR,
        ].join('\n'))
        expect(group.duplicateCount).toBe(0)
    })

    it('cùng xe nhưng khác số lượng là hai đơn riêng, không trùng', () => {
        const [group] = buildReleaseGroups([trip({ items: [{ productName: 'X', qty: 18003 }] }), trip({ items: [{ productName: 'X', qty: 22555 }] })], '2026-12-15', 'C')
        expect(group.orders.map((o) => o.no)).toEqual([1, 2])
        expect(group.orders.some((o) => o.duplicate)).toBe(false)
    })

    it('trùng xe (khác cách viết), tài xế, kho, hàng + số lượng cùng thứ tự thì báo trùng cả hai, không bỏ đơn', () => {
        const items = [{ productName: 'Xăng', qty: 4665 }, { productName: 'Dầu', qty: 100 }]
        const [group] = buildReleaseGroups(
            [trip({ plate: '15H-06356', driver: 'Lê Văn Đương', items }), trip({ plate: '15h 063.56', driver: ' lê văn  đương', items }),
                trip({ plate: '15H-06356', driver: 'Lê Văn Đương', items: [...items].reverse() })],
            '2026-12-15', 'C',
        )
        expect(group.orders).toHaveLength(3)
        expect(group.orders.map((o) => o.duplicate)).toEqual([true, true, false])
        expect(group.orders[0].duplicateWith).toEqual([2])
        expect(group.duplicateCount).toBe(2)
    })

    it('cùng hàng nhưng khác kho thì không trùng; mỗi kho một khối, đánh số lại từ 1', () => {
        const groups = buildReleaseGroups([trip({ warehouse: HL }), trip({ warehouse: DV })], '2026-12-15', 'C')
        expect(groups.map((g) => g.warehouse.name)).toEqual(['Kho Đình Vũ', 'Kho Hải Linh HP'])
        expect(groups.every((g) => g.orders[0].no === 1 && !g.orders[0].duplicate)).toBe(true)
        expect(groups[0].text).toContain('Kho Đình Vũ\n' + RELEASE_SEPARATOR)
    })

    it('xếp theo thứ tự nhập đơn', () => {
        const late = trip({ docNo: 'B', createdAt: new Date(2026, 11, 15, 10) })
        const early = trip({ docNo: 'A', createdAt: new Date(2026, 11, 15, 7) })
        expect(buildReleaseGroups([late, early], '2026-12-15', 'C')[0].orders.map((o) => o.docNo)).toEqual(['A', 'B'])
    })
})

describe('formatReleaseQty', () => {
    it('phân cách nghìn bằng dấu chấm, giữ số nhỏ và số 0', () => {
        expect([formatReleaseQty(41460), formatReleaseQty(855), formatReleaseQty(0), formatReleaseQty(1234.5)]).toEqual(['41.460', '855', '0', '1.234,5'])
    })
})
