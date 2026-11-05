import { Prisma } from '@prisma/client'
import * as ExcelJS from 'exceljs'
import { DailyStockReportService, groupCustomerBalances, productShortName } from './daily-stock-report.service'
import { renderDailyStockReportWorkbook } from './daily-stock-report.workbook'
import type { ConsignmentEvent } from 'src/modules/sales/consignment-ledger.service'

/**
 * Báo cáo tồn hằng ngày: tồn đầu + nhập − xuất = tồn cuối cho từng NCC × kho × mã rút, hàng
 * khách gửi lấy từ cùng sổ với Bảng kê hàng gửi. Màn và Excel gộp mỗi khách một dòng,
 * giữ chi tiết mã TP / NCC trong nguồn số.
 */

const D = (value: number) => new Prisma.Decimal(value)
const OWN = 'party-own'
const DO = 'p-do'
const E10 = 'p-e10'

type Code = 'TP' | 'NCC' | null
type OpeningInput = { warehouseId: string; productId: string; supplierPartyId: string | null; qty: number; releaseCode?: Code }
type DayInput = Omit<OpeningInput, 'qty'> & { day: string; inQty: number; outQty: number }

function makeService(args: { opening: OpeningInput[]; days: DayInput[]; events: ConsignmentEvent[] }) {
    // Không ghi mã thì coi như lô mã TP — trường hợp phổ biến nhất.
    const code = (value: Code | undefined) => (value === undefined ? 'TP' : value)
    const queryRaw = jest
        .fn()
        // Lần 1: tồn đầu kỳ; lần 2: phát sinh theo ngày.
        .mockResolvedValueOnce(args.opening.map((row) => ({ ...row, releaseCode: code(row.releaseCode), qty: D(row.qty) })))
        .mockResolvedValueOnce(
            args.days.map((row) => ({
                ...row,
                releaseCode: code(row.releaseCode),
                inQty: D(row.inQty),
                outQty: D(row.outQty),
                qty: D(row.inQty - row.outQty),
            })),
        )
    const prisma: any = {
        $queryRaw: queryRaw,
        legalEntity: { findMany: jest.fn().mockResolvedValue([{ partyId: OWN }]) },
        user: { findUnique: jest.fn().mockResolvedValue({ name: 'Kế toán kho', username: 'kho' }) },
        warehouse: {
            findMany: jest.fn().mockResolvedValue([
                { id: 'w-hp', code: 'KHLHP', name: 'Hải Linh HP' },
                { id: 'w-bn', code: 'KHLBN', name: 'Hải Linh BN' },
            ]),
        },
        party: {
            findMany: jest.fn().mockResolvedValue([
                { id: 's-hl', code: 'HAILINH', name: 'Hải Linh' },
                { id: 'c-comi', code: 'COMI', name: 'Công ty COMI' },
            ]),
        },
        product: {
            findMany: jest.fn().mockResolvedValue([
                { id: E10, code: 'E10III', name: 'Xăng E10 RON 95 Mức 3', uom: 'LITER' },
                { id: DO, code: 'DO05SII', name: 'Dầu Điêzen 0.05S Mức 2', uom: 'LITER' },
            ]),
        },
    }
    const inventory: any = { stockStates: jest.fn() }
    const ledger: any = { events: jest.fn().mockResolvedValue(args.events) }
    return { service: new DailyStockReportService(prisma, inventory, ledger), inventory }
}

const event = (
    day: string,
    side: ConsignmentEvent['side'],
    qty: number,
    productId = DO,
    supplySource: ConsignmentEvent['supplySource'] = 'TP',
): ConsignmentEvent => ({
    customerPartyId: 'c-comi',
    productId,
    productName: productId === DO ? 'Dầu Điêzen 0.05S Mức 2' : 'Xăng E10 RON 95 Mức 3',
    day,
    side,
    qty,
    supplySource,
})

describe('DailyStockReportService.build', () => {
    it('cộng dồn thẻ kho theo ngày và tổng hợp tồn − khách gửi = còn lại', async () => {
        const { service } = makeService({
            opening: [{ warehouseId: 'w-hp', productId: DO, supplierPartyId: 's-hl', qty: 1000 }],
            days: [
                { warehouseId: 'w-hp', productId: DO, supplierPartyId: 's-hl', day: '2026-10-02', inQty: 500, outQty: 200 },
                { warehouseId: 'w-hp', productId: DO, supplierPartyId: 's-hl', day: '2026-10-05', inQty: 0, outQty: 300 },
            ],
            events: [event('2026-09-20', 'PURCHASED', 600), event('2026-10-03', 'DELIVERED', 100), event('2026-11-01', 'PURCHASED', 999)],
        })

        const report = await service.build({ dateFrom: '2026-10-01', dateTo: '2026-10-31' })

        const card = report.stock.rows[0]
        expect(card.sheetName).toBe('HAILINH-KHLHP-TP')
        expect(card.days.map((day) => day.balance[DO])).toEqual([1300, 1000])
        expect(card.closing[DO]).toBe(1000)
        // Phát sinh sau "đến ngày" không được tính vào hàng khách gửi.
        expect(report.consignment.total[DO]).toBe(500)
        expect(report.consignment.customers.map((row) => row.closing[DO])).toEqual([500])
        expect(report.remaining[DO]).toBe(500)
        // Không phải hôm nay: được bán / được xuất không có nghĩa.
        expect(report.overview).toEqual([
            expect.objectContaining({ productId: DO, stockQty: 1000, consignedQty: 500, remainingQty: 500, sellableQty: null, issuableQty: null }),
        ])
        expect(report.products.map((product) => product.shortName)).toEqual(['DO 0.05S'])
        expect(report.hasUnclassified).toBe(false)
        expect(report.alerts).toEqual([])
        expect(report.generatedBy).toBeNull()
    })

    it('tách tồn, khách gửi và còn lại theo mã TP / mã NCC; lô chưa ghi mã để riêng', async () => {
        const { service } = makeService({
            opening: [
                { warehouseId: 'w-hp', productId: DO, supplierPartyId: 's-hl', qty: 1000, releaseCode: 'TP' },
                { warehouseId: 'w-bn', productId: DO, supplierPartyId: 's-hl', qty: 500, releaseCode: 'NCC' },
                { warehouseId: 'w-hp', productId: DO, supplierPartyId: 's-hl', qty: 70, releaseCode: null },
            ],
            days: [],
            events: [event('2026-10-01', 'PURCHASED', 300, DO, 'TP'), event('2026-10-02', 'PURCHASED', 600, DO, 'NCC')],
        })

        const report = await service.build({ dateFrom: '2026-10-01', dateTo: '2026-10-31' })

        expect(report.overview[0]).toMatchObject({
            stockByCode: { TP: 1000, NCC: 500, NONE: 70 },
            consignedByCode: { TP: 300, NCC: 600, NONE: 0 },
            remainingByCode: { TP: 700, NCC: -100, NONE: 70 },
            stockQty: 1570,
            remainingQty: 670,
        })
        expect(report.hasUnclassified).toBe(true)
        expect(report.stock.rows.map((row) => row.sheetName)).toEqual(['HAILINH-KHLBN-NCC', 'HAILINH-KHLHP-TP', 'HAILINH-KHLHP-CHUA RO MA'])
        expect(report.consignment.rows.map((row) => row.sheetName)).toEqual(['KH-COMI-TP', 'KH-COMI-NCC'])
        // Khách mua hàng NCC thì phải trả bằng hàng NCC: thiếu 100 dù tổng tồn vẫn dư.
        expect(report.alerts).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ type: 'CONSIGNMENT_SHORTAGE', releaseCode: 'NCC', stockQty: 500, consignedQty: 600, shortageQty: 100 }),
                expect.objectContaining({ type: 'UNCLASSIFIED_RELEASE', qty: 70 }),
            ]),
        )
        expect(report.alerts).toHaveLength(2)
    })

    it('đưa tồn âm và thiếu hàng trả khách vào danh sách cần chú ý', async () => {
        const { service } = makeService({
            opening: [{ warehouseId: 'w-bn', productId: E10, supplierPartyId: 's-hl', qty: 100 }],
            days: [{ warehouseId: 'w-bn', productId: E10, supplierPartyId: 's-hl', day: '2026-10-10', inQty: 0, outQty: 150 }],
            events: [event('2026-10-01', 'PURCHASED', 400, E10)],
        })

        const report = await service.build({ dateFrom: '2026-10-01', dateTo: '2026-10-31' })

        expect(report.alerts).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ type: 'NEGATIVE_STOCK', day: '2026-10-10', qty: -50, closingQty: -50 }),
                expect.objectContaining({ type: 'CONSIGNMENT_SHORTAGE', releaseCode: 'TP', stockQty: -50, consignedQty: 400, shortageQty: 450 }),
            ]),
        )
    })

    it('lô chưa gắn NCC vẫn vào tổng tồn và được cảnh báo', async () => {
        const { service } = makeService({
            opening: [{ warehouseId: 'w-hp', productId: DO, supplierPartyId: null, qty: 70 }],
            days: [],
            events: [],
        })

        const report = await service.build({ dateFrom: '2026-10-01', dateTo: '2026-10-31' })

        expect(report.stock.total[DO]).toBe(70)
        expect(report.stock.rows[0].sheetName).toBe('KHONG RO NCC-KHLHP-TP')
        expect(report.alerts).toEqual([expect.objectContaining({ type: 'UNKNOWN_SUPPLIER', qty: 70 })])
    })

    it('từ chối kỳ dài hơn 92 ngày và kỳ ngược', async () => {
        const { service } = makeService({ opening: [], days: [], events: [] })
        await expect(service.build({ dateFrom: '2026-01-01', dateTo: '2026-10-31' })).rejects.toMatchObject({
            response: { code: 'REPORT_PERIOD_TOO_LONG' },
        })
        await expect(service.build({ dateFrom: '2026-10-31', dateTo: '2026-10-01' })).rejects.toMatchObject({
            response: { code: 'REPORT_PERIOD_INVALID' },
        })
    })
})

describe('groupCustomerBalances', () => {
    it('gộp nguồn theo khách, bỏ khách hết hàng, giữ số âm và các mặt hàng bù trừ nhau', () => {
        const customer = (id: string) => ({ id, code: id, name: id })
        expect(groupCustomerBalances([
            { customer: customer('COMI'), closing: { [DO]: 100.1 } },
            { customer: customer('COMI'), closing: { [DO]: 200.2, [E10]: 20 } },
            { customer: customer('EMPTY'), closing: { [DO]: 0 } },
            { customer: customer('NEGATIVE'), closing: { [DO]: -10 } },
            { customer: customer('OFFSET'), closing: { [DO]: 10, [E10]: -10 } },
        ])).toEqual([
            { key: 'COMI', customer: customer('COMI'), closing: { [DO]: 300.3, [E10]: 20 } },
            { key: 'OFFSET', customer: customer('OFFSET'), closing: { [DO]: 10, [E10]: -10 } },
            { key: 'NEGATIVE', customer: customer('NEGATIVE'), closing: { [DO]: -10 } },
        ])
    })
})

describe('renderDailyStockReportWorkbook', () => {
    it('xuất hai sheet, của khách + của mình = tổng kho; mỗi khách một dòng gộp TP/NCC', async () => {
        const { service } = makeService({
            opening: [
                { warehouseId: 'w-hp', productId: DO, supplierPartyId: 's-hl', qty: 1000 },
                { warehouseId: 'w-hp', productId: E10, supplierPartyId: 's-hl', qty: 200 },
                { warehouseId: 'w-bn', productId: DO, supplierPartyId: 's-hl', qty: 400, releaseCode: 'NCC' },
            ],
            days: [{ warehouseId: 'w-hp', productId: DO, supplierPartyId: 's-hl', day: '2026-10-02', inQty: 0, outQty: 100 }],
            events: [event('2026-10-01', 'PURCHASED', 300), event('2026-10-02', 'PURCHASED', 100, DO, 'NCC')],
        })
        const report = await service.build({ dateFrom: '2026-10-01', dateTo: '2026-10-31' })

        const workbook = new ExcelJS.Workbook()
        await workbook.xlsx.load((await renderDailyStockReportWorkbook(report)) as any)

        expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual(['TONG HOP', 'KHACH CON HANG'])
        const summary = workbook.getWorksheet('TONG HOP')!
        const rows = summary.getRows(1, summary.rowCount)!
        expect(summary.getRow(4).values).toEqual([undefined, 'Mặt hàng', 'Tổng tại kho', 'Của khách', 'Của mình'])
        const doRow = rows.find((row) => row.getCell(1).value === 'DO 0.05S')!
        const e10Row = rows.find((row) => row.getCell(1).value === 'E10 RON95')!
        expect(doRow.number).toBeLessThan(e10Row.number)
        expect([2, 3, 4].map((col) => doRow.getCell(col).value)).toEqual([1300, 400, 900])
        expect(e10Row.getCell(4).value).toBe(200)
        const customers = workbook.getWorksheet('KHACH CON HANG')!
        expect(customers.getRow(5).values).toEqual([undefined, 'COMI', 'Công ty COMI', 400, 0])
        expect(customers.getRow(6).getCell(1).value).toBe('Tổng của khách')
        expect(customers.getRow(6).getCell(3).value).toBe(doRow.getCell(3).value)
        expect(customers.getRow(6).getCell(4).value).toBe(e10Row.getCell(3).value)
    })

    it('không cho sai lệch từng mặt hàng bù trừ nhau dù tổng số lít vẫn khớp', async () => {
        const { service } = makeService({
            opening: [
                { warehouseId: 'w-hp', productId: DO, supplierPartyId: 's-hl', qty: 1000 },
                { warehouseId: 'w-hp', productId: E10, supplierPartyId: 's-hl', qty: 200 },
            ], days: [], events: [],
        })
        const report = await service.build({ dateTo: '2026-10-31' })
        report.stock.total[DO] += 10
        report.stock.total[E10] -= 10
        await expect(renderDailyStockReportWorkbook(report)).rejects.toThrow('DAILY_STOCK_REPORT_TOTAL_MISMATCH')
    })

    it('giữ tồn âm và cảnh báo thiếu hàng đúng mã trên trang tổng hợp', async () => {
        const { service } = makeService({
            opening: [{ warehouseId: 'w-hp', productId: DO, supplierPartyId: 's-hl', qty: 100, releaseCode: 'TP' }],
            days: [], events: [event('2026-10-01', 'PURCHASED', 200, DO, 'NCC')],
        })
        const report = await service.build({ dateTo: '2026-10-31' })
        const workbook = new ExcelJS.Workbook()
        await workbook.xlsx.load((await renderDailyStockReportWorkbook(report)) as any)
        const summary = workbook.getWorksheet('TONG HOP')!
        expect(summary.getRow(5).getCell(4).value).toBe(-100)
        expect(summary.getRows(1, summary.rowCount)!.some((row) => String(row.getCell(1).value).includes('200 lít Mã NCC'))).toBe(true)
    })
})

describe('productShortName', () => {
    it.each([
        ['Dầu Điêzen 0.05S Mức 2', 'DO05SII', 'DO 0.05S'],
        ['Dầu Điêzen 0.001S Mức 5', 'DO01SV', 'DO 0.001S'],
        ['Xăng E10 RON 95 Mức 3', 'E10III', 'E10 RON95'],
        ['Xăng E5 RON 92 Mức 2', 'E5II', 'E5 RON92'],
        ['Xăng RON 95 Mức 3', 'A95III', 'RON95'],
        ['Dầu nhờn', 'NHON', 'NHON'],
    ])('%s → %s', (name, code, expected) => {
        expect(productShortName(name, code)).toBe(expected)
    })
})
