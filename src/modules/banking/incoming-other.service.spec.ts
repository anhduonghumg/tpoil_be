import { IncomingOtherService, type IncomingOtherTarget } from './incoming-other.service'

const service = new IncomingOtherService({} as any)
const refund: IncomingOtherTarget = {
    key: 'RF:r1', kind: 'REFUND', id: 'r1', label: 'NCC hoàn · TE2026110007-ANHPHATPETRO', detail: '', amount: 3_072_272_248,
    date: '2026-11-15T00:00:00Z', bankAccountId: null, purchaseOrderId: 'o1', orderNo: 'TE2026110007-ANHPHATPETRO', partyName: 'CÔNG TY CỔ PHẦN ANH PHÁT PETRO',
}
const disbursement: IncomingOtherTarget = {
    key: 'DB:l1', kind: 'DISBURSEMENT', id: 'l1', label: 'Giải ngân · X-DNTT', detail: '', amount: 5_000_000_000,
    date: '2026-11-15T00:00:00Z', bankAccountId: 'acc1', purchaseOrderId: 'o2', orderNo: 'TE1', partyName: 'Vietcombank',
}
const txn = (amount: number, description: string, bankAccountId = 'acc1') => ({ amount, txnDate: new Date('2026-11-16T03:00:00Z'), description, counterpartyName: null, bankAccountId })

describe('IncomingOtherService.suggest', () => {
    it('is sure about a supplier refund with the exact amount and the order code (bank strips the hyphen)', () => {
        const [best] = service.suggest(txn(3_072_272_248, 'ANHPHATPETRO HOAN TIEN DON TE2026110007ANHPHATPETRO'), [refund])
        expect(best).toMatchObject({ key: 'RF:r1', confidence: 'HIGH' })
    })

    it('only suggests (needs review) when the amount matches but nothing names the order or supplier', () => {
        const [best] = service.suggest(txn(3_072_272_248, 'CHUYEN TIEN'), [refund])
        expect(best).toMatchObject({ key: 'RF:r1', confidence: 'MEDIUM' })
    })

    it('ignores a refund that neither matches the amount nor names the order', () => {
        expect(service.suggest(txn(1_000_000, 'THANH TOAN HOA DON 123'), [refund])).toEqual([])
    })

    it('is sure about a disbursement on the right account with "giải ngân" in the text', () => {
        const [best] = service.suggest(txn(5_000_000_000, 'GIAI NGAN KHOAN VAY HD 01/2026'), [disbursement])
        expect(best).toMatchObject({ key: 'DB:l1', confidence: 'HIGH' })
    })

    it('never matches a disbursement that landed on another account', () => {
        expect(service.suggest(txn(5_000_000_000, 'GIAI NGAN', 'acc2'), [disbursement])).toEqual([])
    })

    it('does not pick on its own between two equally sure targets', () => {
        const twin = { ...refund, key: 'RF:r2', id: 'r2' }
        const [best] = service.suggest(txn(3_072_272_248, 'HOAN TIEN TE2026110007ANHPHATPETRO'), [refund, twin])
        expect(best.confidence).toBe('MEDIUM')
    })
})
