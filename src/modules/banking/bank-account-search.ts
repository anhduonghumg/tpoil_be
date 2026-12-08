import { BadRequestException } from '@nestjs/common'
import { Prisma } from '@prisma/client'

/** Commas and OR separate groups; AND joins terms within each group. Quoted operators are literal text. */
export function bankAccountSearchWhere(search?: string): Prisma.BankTransactionWhereInput | undefined {
    const input = search?.trim()
    if (!input) return undefined
    if ((input.match(/"/g)?.length ?? 0) % 2) {
        throw new BadRequestException('Từ khóa TK nhận thiếu dấu đóng ngoặc kép.')
    }
    const tokens = input.match(/"[^"]*"|,|[^\s",]+/g) ?? []
    const groups: string[][] = [[]]
    let words: string[] = []
    const finishTerm = () => {
        const term = words.join(' ').trim()
        if (!term) throw new BadRequestException('Nhập từ khóa ở hai bên AND / OR của TK nhận.')
        groups[groups.length - 1].push(term)
        words = []
    }
    for (const token of tokens) {
        if (token === ',' || /^(AND|OR)$/i.test(token)) {
            finishTerm()
            if (token === ',' || token.toUpperCase() === 'OR') groups.push([])
        } else {
            words.push(token.startsWith('"') ? token.slice(1, -1) : token)
        }
    }
    finishTerm()
    return {
        OR: groups.map((terms) => ({
            AND: terms.map((term) => ({
                bankAccount: {
                    is: {
                        OR: ['bankCode', 'bankName', 'accountNo', 'accountName'].map((field) => ({
                            [field]: { contains: term, mode: 'insensitive' },
                        })),
                    },
                },
            })),
        })),
    }
}
