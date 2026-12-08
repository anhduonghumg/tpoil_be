import { BadRequestException } from '@nestjs/common'
import { plainToInstance } from 'class-transformer'
import { validate } from 'class-validator'
import { bankAccountSearchWhere } from './bank-account-search'
import { BankingService } from './banking.service'
import { QueryBankTransactionsDto } from './dto/query-bank-transactions.dto'

const fields = (term: string) => ({
    bankAccount: { is: { OR: ['bankCode', 'bankName', 'accountNo', 'accountName'].map((field) => ({ [field]: { contains: term, mode: 'insensitive' } })) } },
})

describe('receiving bank account boolean search', () => {
    it.each(['5010561429, 22343555', '5010561429,22343555', '5010561429 OR 22343555'])('returns both receiving accounts for %s', (input) => {
        expect(bankAccountSearchWhere(input)).toEqual({ OR: [
            { AND: [fields('5010561429')] }, { AND: [fields('22343555')] },
        ] })
    })

    it('matches AND terms across the bank and account fields, with OR between groups', () => {
        expect(bankAccountSearchWhere('BIDV and 501 OR MB')).toEqual({
            OR: [{ AND: [fields('BIDV'), fields('501')] }, { AND: [fields('MB')] }],
        })
    })

    it('preserves phrases and quoted operators', () => {
        expect(bankAccountSearchWhere('"BIDV OR MB" AND 501')).toEqual({ OR: [{ AND: [fields('BIDV OR MB'), fields('501')] }] })
        expect(bankAccountSearchWhere('Ngân hàng đầu tư')).toEqual({ OR: [{ AND: [fields('Ngân hàng đầu tư')] }] })
        expect(bankAccountSearchWhere('')).toBeUndefined()
        expect(bankAccountSearchWhere('   ')).toBeUndefined()
    })

    it.each(['AND BIDV', 'BIDV OR', 'BIDV AND OR MB', '"BIDV', '""', ',501', '501,', '501,,223'])('rejects malformed expression %s', (input) => {
        expect(() => bankAccountSearchWhere(input)).toThrow(BadRequestException)
    })

    it('validates the query length and retains the search through DTO transformation', async () => {
        const query = plainToInstance(QueryBankTransactionsDto, { bankAccountSearch: 'BIDV OR MB', page: '2' })
        expect(await validate(query, { whitelist: true })).toEqual([])
        expect(query).toMatchObject({ bankAccountSearch: 'BIDV OR MB', page: 2 })
        expect(await validate(plainToInstance(QueryBankTransactionsDto, { bankAccountSearch: 'x'.repeat(501) }))).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'bankAccountSearch' })]))
    })

    it('applies account search together with keyword and exact account before server pagination and count', async () => {
        const prisma = {
            bankTransaction: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(1001) },
            $transaction: jest.fn(async (queries: Promise<unknown>[]) => Promise.all(queries)),
        }
        const service = new BankingService(prisma as any, {} as any, {} as any)
        const result = await service.listTransactions({ page: 2, pageSize: 30, bankAccountId: 'account-1', bankAccountSearch: 'BIDV AND 501 OR MB', keyword: 'khach', direction: 'IN' })
        const list = prisma.bankTransaction.findMany.mock.calls[0][0]
        expect(list).toMatchObject({ skip: 30, take: 30, where: {
            bankAccountId: 'account-1', direction: 'IN', AND: [bankAccountSearchWhere('BIDV AND 501 OR MB')],
            OR: expect.arrayContaining([{ description: { contains: 'khach', mode: 'insensitive' } }]),
        } })
        expect(prisma.bankTransaction.count).toHaveBeenCalledWith({ where: list.where })
        expect(result.meta).toMatchObject({ page: 2, total: 1001, totalPages: 34 })
    })
})
