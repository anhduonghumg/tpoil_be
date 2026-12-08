import { BadRequestException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import type { SupplierPayablesQueryDto } from './supplier-payables.dto'

export type PayablesRef = { id: string; code: string; name: string }
export type PayablesBankRef = { id: string; reference: string; date: string; bankCode: string; accountNo: string; amount: string; currency: string; description: string; direction: string; counterpartyName: string | null }
export type PayablesEvent = {
    id: string
    date: string
    supplier: PayablesRef
    legalEntity: PayablesRef
    currency: string
    kind: 'PURCHASE' | 'PAYMENT' | 'ADJUSTMENT' | 'OPENING'
    amount: string
    documentNo: string
    description: string
    sourceHref?: string
    banks: PayablesBankRef[]
    provisional?: boolean
}
export type PayablesIssue = { supplier: PayablesRef; legalEntity: PayablesRef; currency: string; documentNo: string; message: string; sourceHref: string }
export type PayablesMovement = PayablesEvent & { increase: string; decrease: string; balance: string }
export type PayablesTotals = { opening: string; purchases: string; payments: string; adjustments: string; closing: string; payable: string; advance: string }
export type PayablesRow = PayablesTotals & {
    key: string; supplier: PayablesRef; legalEntity: PayablesRef; currency: string; provisional: boolean; issueCount: number
    movements: PayablesMovement[]
}

export function payablesPeriod(query: Pick<SupplierPayablesQueryDto, 'dateFrom' | 'dateTo'>) {
    const valid = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day ?? '') && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day
    if (!valid(query.dateFrom) || !valid(query.dateTo) || query.dateFrom > query.dateTo) {
        throw new BadRequestException('Chọn khoảng thời gian hợp lệ: từ ngày phải trước hoặc bằng đến ngày.')
    }
    return { fromAt: new Date(`${query.dateFrom}T00:00:00+07:00`), toExclusiveAt: new Date(new Date(`${query.dateTo}T00:00:00+07:00`).getTime() + 86400000) }
}

const ReportDecimal = Prisma.Decimal.clone({ precision: 40, toExpPos: 40, toExpNeg: -30 })
export const payablesMoney = (value: Prisma.Decimal.Value = 0) => new ReportDecimal(value)
const decimal = payablesMoney
const keyOf = (supplierId: string, entityId: string, currency: string) => `${supplierId}:${entityId}:${currency}`
const ZERO: PayablesTotals = { opening: '0', purchases: '0', payments: '0', adjustments: '0', closing: '0', payable: '0', advance: '0' }

/** Opening includes all prior events; only in-period movements enter the five movement columns. */
export function summarizePayables(events: PayablesEvent[], issues: PayablesIssue[], query: SupplierPayablesQueryDto) {
    const period = payablesPeriod(query)
    const currency = query.currency ?? 'VND'
    const keyword = query.keyword?.trim().toLocaleLowerCase('vi-VN')
    const matches = (value: { supplier: PayablesRef; legalEntity: PayablesRef; currency: string }) => value.currency === currency &&
        (!query.supplierPartyId || value.supplier.id === query.supplierPartyId) && (!query.legalEntityId || value.legalEntity.id === query.legalEntityId) &&
        (!keyword || `${value.supplier.code} ${value.supplier.name}`.toLocaleLowerCase('vi-VN').includes(keyword))
    const byKey = new Map<string, PayablesRow>()
    const ensure = (source: { supplier: PayablesRef; legalEntity: PayablesRef; currency: string }) => {
        const key = keyOf(source.supplier.id, source.legalEntity.id, source.currency)
        let row = byKey.get(key)
        if (!row) {
            row = { ...ZERO, key, supplier: source.supplier, legalEntity: source.legalEntity, currency: source.currency, provisional: false, issueCount: 0, movements: [] }
            byKey.set(key, row)
        }
        return row
    }
    const eligible = events.filter((event) => matches(event) && event.date <= query.dateTo)
        .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
    for (const event of eligible) {
        const row = ensure(event)
        row.provisional ||= Boolean(event.provisional)
        const amount = decimal(event.amount)
        if (event.date < query.dateFrom || event.kind === 'OPENING' && event.date === query.dateFrom) {
            row.opening = decimal(row.opening).plus(amount).toString()
        } else {
            const field = event.kind === 'PURCHASE' ? 'purchases' : event.kind === 'PAYMENT' ? 'payments' : 'adjustments'
            row[field] = decimal(row[field]).plus(field === 'payments' ? amount.negated() : amount).toString()
            row.movements.push({ ...event, increase: Prisma.Decimal.max(amount, 0).toString(), decrease: Prisma.Decimal.max(amount.negated(), 0).toString(), balance: '0' })
        }
    }
    const filteredIssues = issues.filter(matches)
    for (const issue of filteredIssues) ensure(issue).issueCount++
    const rows = [...byKey.values()].filter((row) => row.issueCount || !decimal(row.opening).isZero() || row.movements.length)
        .sort((a, b) => a.supplier.code.localeCompare(b.supplier.code, 'vi') || a.legalEntity.code.localeCompare(b.legalEntity.code))
    for (const row of rows) {
        let balance = decimal(row.opening)
        for (const movement of row.movements) {
            balance = balance.plus(movement.amount)
            movement.balance = balance.toString()
        }
        row.closing = balance.toString()
        row.payable = Prisma.Decimal.max(balance, 0).toString()
        row.advance = Prisma.Decimal.max(balance.negated(), 0).toString()
        if (!decimal(row.opening).plus(row.purchases).minus(row.payments).plus(row.adjustments).equals(balance)) throw new Error('SUPPLIER_PAYABLES_TOTAL_MISMATCH')
    }
    const totals = { ...ZERO }
    for (const field of Object.keys(ZERO) as Array<keyof PayablesTotals>) totals[field] = rows.reduce((sum, row) => sum.plus(row[field]), decimal()).toString()
    return { dateFrom: query.dateFrom, dateTo: query.dateTo, currency, rows, totals, issues: filteredIssues, period }
}
