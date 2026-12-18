import { BadRequestException } from '@nestjs/common'
import { createHash } from 'node:crypto'
import type { InputInvoice, InputInvoiceDraft, Prisma } from '@prisma/client'
import { tax, type Row } from './misa-input'

export function fingerprint(inv: InputInvoice) {
    const r = inv.payload as Row
    // Ignore synchronization timestamps and subsequent MISA payment updates.
    return createHash('sha256')
        .update(
            JSON.stringify([
                inv.invoiceNo,
                inv.series,
                inv.template,
                inv.issued,
                inv.buyerTax,
                inv.sellerTax,
                inv.status,
                inv.currency,
                inv.net,
                inv.vat,
                inv.total,
                r.StatusInvoice,
                r.SignatureStatus,
                r.SellerRiskStatus,
                r.Items,
                r.ListVat,
            ]),
        )
        .digest('hex')
}
export function identity(inv: InputInvoice, entity: string) {
    return JSON.stringify([entity, tax(inv.sellerTax), inv.series.trim().toUpperCase(), inv.invoiceNo.trim().replace(/^0+(?=\d)/, '')])
}
export async function lockSource(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT "id" FROM "InputInvoice" WHERE "id"=${id}::uuid FOR UPDATE`
    return tx.inputInvoice.findUniqueOrThrow({
        where: { id },
        include: {
            connection: {
                select: {
                    environment: true,
                    active: true,
                    taxCode: true,
                    legalEntityId: true,
                    entity: { select: { party: { select: { taxCode: true } } } },
                },
            },
        },
    })
}
export function usable(inv: Awaited<ReturnType<typeof lockSource>>) {
    const actual = inv.connection.entity.party.taxCode?.trim()
    return (
        inv.connection.environment === 'PRODUCTION' &&
        inv.status === 'OTHER' &&
        !!inv.series.trim() &&
        !!inv.invoiceNo.trim() &&
        !!tax(inv.buyerTax) &&
        tax(inv.buyerTax) === tax(inv.connection.taxCode) &&
        (!actual || tax(actual) === tax(inv.buyerTax)) &&
        inv.currency === 'VND' &&
        inv.total.gt(0)
    )
}
export async function assertSourceCurrent(tx: Prisma.TransactionClient, link: InputInvoiceDraft) {
    const inv = await lockSource(tx, link.inputId)
    if (!inv.connection.active || !usable(inv) || fingerprint(inv) !== link.fingerprint)
        throw new BadRequestException('Nguồn MISA đã thay đổi. Kiểm tra lại trước khi ghi sổ.')
}
