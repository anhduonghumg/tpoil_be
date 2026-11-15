import { OutgoingMatchService, type OutgoingTarget } from './outgoing-match.service'

const service = new OutgoingMatchService(null as any, null as any, null as any, null as any, null as any)
const suggest = (txn: any, targets: OutgoingTarget[], payer: string | null = null) => (service as any).suggest(txn, targets, payer)

const ACC = 'acc-bidv'
const txn = (patch: Partial<any> = {}) => ({
    id: 't1',
    bankAccountId: ACC,
    txnDate: new Date('2026-11-13T09:00:00Z'),
    amount: 1_250_000_000,
    remaining: 1_250_000_000,
    matched: 0,
    description: 'THIEN PHUC THANH TOAN DH TM260900033 TOANCAU',
    counterpartyName: null,
    counterpartyAcc: null,
    ...patch,
})
const target = (patch: Partial<OutgoingTarget> = {}): OutgoingTarget => ({
    key: 'CL:11111111-1111-1111-1111-111111111111:-',
    type: 'CL',
    source: 'TM_LOT',
    title: 'TM260900033TOANCAU',
    subtitle: '',
    orderNo: 'TM260900033TOANCAU',
    requestNo: 'TM260900033TOANCAU-DNTT-0001',
    partyCode: 'TOANCAU',
    partyName: 'Toàn Cầu',
    lineNo: 1,
    remaining: 1_250_000_000,
    sourceAccountId: ACC,
    beneficiaryAccountNos: ['115002664359'],
    dueDate: new Date('2026-11-12T00:00:00Z'),
    recorded: false,
    ...patch,
})

describe('OutgoingMatchService.suggest', () => {
    it('mã đơn trong nội dung + đúng số tiền → chắc chắn', () => {
        const [top] = suggest(txn(), [target()])
        expect(top.confidence).toBe('HIGH')
        expect(top.exact).toBe(true)
        expect(top.reasons).toContain('Mã đơn TM260900033TOANCAU')
    })

    it('không có mã đơn nhưng STK người nhận trùng tài khoản của đợt → chắc chắn', () => {
        const [top] = suggest(txn({ description: 'CHUYEN TIEN HANG' }), [target()], '115002664359')
        expect(top.confidence).toBe('HIGH')
        expect(top.reasons.some((reason: string) => reason.startsWith('STK nhận'))).toBe(true)
    })

    it('mã đơn đúng nhưng lệch số tiền → cần xem', () => {
        const [top] = suggest(txn({ amount: 740_000_000, remaining: 740_000_000 }), [target({ remaining: 12_040_000_000 })])
        expect(top.confidence).toBe('MEDIUM')
        expect(top.exact).toBe(false)
    })

    it('chỉ cùng số tiền, gần ngày dự kiến → cần xem; xa ngày → không gợi ý', () => {
        const plain = txn({ description: 'CHUYEN TIEN' })
        expect(suggest(plain, [target({ orderNo: 'TM999999999X', title: 'X' })])[0]?.confidence).toBe('MEDIUM')
        expect(suggest(plain, [target({ orderNo: 'TM999999999X', title: 'X', dueDate: new Date('2026-09-01') })])).toHaveLength(0)
    })

    it('mã đơn cùng số nhưng khác đuôi mã NCC → không nhận là mã đơn', () => {
        const term = target({ type: 'TI', source: 'TERM', orderNo: 'TE2026110003-HAILINH', title: 'TE2026110003-HAILINH', beneficiaryAccountNos: [] })
        const result = suggest(txn({ description: 'THIEN PHUC THANH TOAN TE2026110003-ANHPHATPETRO' }), [term])
        expect(result.every((s: any) => s.confidence !== 'HIGH')).toBe(true)
        expect(result.flatMap((s: any) => s.reasons)).not.toContain('Mã đơn TE2026110003-HAILINH')
    })

    it('hồ sơ chi từ tài khoản khác thì không gợi ý', () => {
        expect(suggest(txn(), [target({ sourceAccountId: 'acc-vcb' })])).toHaveLength(0)
    })

    it('hồ sơ chi khác nhận ra theo số hồ sơ trong nội dung', () => {
        const general = target({ key: 'GR:22222222-2222-2222-2222-222222222222', type: 'GR', source: 'GENERAL', orderNo: null, requestNo: 'DNC-202611-00007', title: 'DNC-202611-00007', sourceAccountId: null, beneficiaryAccountNos: [] })
        const [top] = suggest(txn({ description: 'TT DNC-202611-00007 PHI KIEM DINH' }), [general])
        expect(top.confidence).toBe('HIGH')
        expect(top.reasons).toContain('Số hồ sơ DNC-202611-00007')
    })

    it('lần chi đã ghi nhận xếp trước đợt chưa ghi nhận khi cùng mức chắc chắn', () => {
        const recorded = target({ key: 'CP:33333333-3333-3333-3333-333333333333', type: 'CP', recorded: true })
        const result = suggest(txn(), [target(), recorded])
        expect(result[0].type).toBe('CP')
    })
})

describe('OutgoingMatchService.suggest — phí ngân hàng', () => {
    it('dòng sao kê lớn hơn đợt chi 11.000 đ, có mã đơn → chắc chắn, gợi ý tách phí', () => {
        const [top] = suggest(txn({ amount: 1_250_011_000, remaining: 1_250_011_000 }), [target()])
        expect(top.confidence).toBe('HIGH')
        expect(top.exact).toBe(false)
        expect(top.feeDiff).toBe(11_000)
        expect(top.reasons.some((reason: string) => reason.includes('phí NH'))).toBe(true)
    })

    it('lệch quá ngưỡng phí → chỉ cần xem, không tự tách phí', () => {
        const [top] = suggest(txn({ amount: 1_251_000_000, remaining: 1_251_000_000 }), [target()])
        expect(top.confidence).toBe('MEDIUM')
        expect(top.feeDiff).toBeUndefined()
    })

    it('dòng sao kê nhỏ hơn hồ sơ không bị coi là phí', () => {
        const [top] = suggest(txn({ amount: 1_249_989_000, remaining: 1_249_989_000 }), [target()])
        expect(top.feeDiff).toBeUndefined()
    })
})
