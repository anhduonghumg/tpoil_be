import { BadRequestException } from '@nestjs/common'
import { createHash } from 'node:crypto'
import { Prisma, SalesInvoiceDocumentType, SalesInvoiceStatus, type InputInvoiceConnection, type OutputInvoice } from '@prisma/client'
import { invoiceDay, isoDay, moneyReader, tax, validId, type Row } from 'src/modules/purchases/input-invoices/misa-input'

/**
 * Hóa đơn đầu ra lấy từ CQT (MISA meInvoice Bot) đối chiếu với hóa đơn hệ thống đã phát hành.
 * Chỉ đọc và cảnh báo: không bao giờ tự sửa đơn bán, kho hay công nợ theo dữ liệu CQT.
 */
type Db = Prisma.TransactionClient

const D = Prisma.Decimal
const int = (x: unknown) => (x !== null && x !== '' && Number.isInteger(Number(x)) ? Number(x) : null)

/** StatusInvoice của MISA (TThaiHDonEnum). */
export const CQT_STATUS: Record<number, string> = {
    1: 'Hóa đơn gốc',
    2: 'Hóa đơn thay thế',
    3: 'Hóa đơn điều chỉnh',
    4: 'Đã bị thay thế',
    5: 'Đã bị điều chỉnh',
    6: 'Đã bị hủy',
    7: 'Chưa xác định',
}
const SYSTEM_STATUS: Record<SalesInvoiceStatus, string> = {
    DRAFT: 'Nháp',
    PENDING_ISSUE: 'Đang chờ phát hành',
    ISSUED: 'Đã phát hành',
    ISSUE_FAILED: 'Phát hành lỗi',
    CANCELLED: 'Đã hủy',
    REPLACED: 'Đã bị thay thế',
}
const DOC_TYPE: Record<number, SalesInvoiceDocumentType> = {
    1: SalesInvoiceDocumentType.ORIGINAL,
    2: SalesInvoiceDocumentType.REPLACEMENT,
    3: SalesInvoiceDocumentType.ADJUSTMENT,
}
const DOC_LABEL: Record<SalesInvoiceDocumentType, string> = { ORIGINAL: 'Gốc', REPLACEMENT: 'Thay thế', ADJUSTMENT: 'Điều chỉnh' }

/** Ký hiệu: hệ thống lưu lúc 7 ký tự (1C26TPL) lúc 6 (C26TPL); MISA Bot tách mẫu số riêng. */
export const serialKey = (s: unknown) =>
    String(s ?? '')
        .trim()
        .toUpperCase()
        .slice(-6)
export const numberKey = (s: unknown) =>
    String(s ?? '')
        .trim()
        .replace(/^0+(?=\d)/, '')

export function normalizeOut(c: Pick<InputInvoiceConnection, 'id' | 'org' | 'subscriber' | 'taxCode'>, r: Row) {
    if ((r.OrgId && r.OrgId !== c.org) || (r.SubscriberId && r.SubscriberId !== c.subscriber))
        throw new BadRequestException('Dữ liệu khác tổ chức MISA đã chọn.')
    const externalId = validId(r.InvoiceId ?? r.Id)
    const issued = invoiceDay(r)
    const { currency, money } = moneyReader(r)
    const info: Row = r.InfoND123 && typeof r.InfoND123 === 'object' ? r.InfoND123 : {}
    const processing = int(info.ProcessingStatus)
    const sourceStatus = int(r.StatusInvoice)
    const sellerTax = String(r.SellerTaxCode ?? '')
    const buyer = String(r.BuyerName ?? '')
    const buyerTax = String(r.BuyerTaxCode ?? '')
    const invoiceNo = String(r.InvoiceNo ?? '')
    const series = String(r.Series ?? '')
    const cqtCode = r.MCCQT ? String(r.MCCQT) : null
    const items = Array.isArray(r.Items) ? r.Items : []
    const status = r.IsDeleted
        ? 'DELETED'
        : tax(sellerTax) !== tax(c.taxCode)
          ? 'SELLER'
          : processing === 2 || processing === 4
            ? 'REJECTED'
            : r.IsInvoiceAdjust || r.IsRelativeInvoice || [2, 3, 4, 5, 6].includes(sourceStatus ?? 0)
              ? 'CHANGE'
              : 'OTHER'
    return {
        connectionId: c.id,
        externalId,
        transId: r.TransId ? String(r.TransId) : null,
        invoiceNo,
        series,
        template: String(r.TemplateNo ?? ''),
        issued: new Date(issued),
        buyer,
        buyerTax,
        sellerTax,
        currency,
        net: money('TotalAmountWithoutVat'),
        vat: money('TotalVATAmount', true),
        total: money('TotalAmount'),
        status,
        sourceStatus,
        processing,
        cqtCode,
        hasXml: r.IsHasXml === true,
        hasPdf: r.IsHasPdf === true,
        search: [buyer, buyerTax, invoiceNo, series, cqtCode ?? '', ...items.map((i) => String(i?.ItemName ?? ''))].join(' '),
        payload: r as Prisma.InputJsonObject,
    }
}

export const systemSelect = {
    id: true,
    status: true,
    documentType: true,
    invoiceDate: true,
    buyerTaxCode: true,
    currency: true,
    taxTotal: true,
    grandTotal: true,
    misaInvoiceNo: true,
    misaSerial: true,
    misaTransactionId: true,
    lines: { orderBy: { lineNo: 'asc' }, select: { qty: true, unitPrice: true, taxRateName: true } },
    corrections: {
        where: { status: { in: [SalesInvoiceStatus.ISSUED, SalesInvoiceStatus.REPLACED] } },
        select: { documentType: true },
    },
} satisfies Prisma.SalesInvoiceSelect
export type SystemInvoice = Prisma.SalesInvoiceGetPayload<{ select: typeof systemSelect }>

/** Một chỗ lệch: cái gì, hệ thống ghi gì, CQT ghi gì. */
export type Diff = { kind: string; label: string; system: string | null; cqt: string | null }

const vn = (x: Prisma.Decimal.Value) => new D(x).toNumber().toLocaleString('vi-VN', { maximumFractionDigits: 4 })
const day = (d: Date) => d.toISOString().slice(0, 10)
/** Nhãn thuế hệ thống → mã VatRate của MISA (-1 KCT, -2 KKKNT). Nhãn lạ thì bỏ qua, không đoán. */
export function rateCode(name: string | null) {
    const label = (name ?? '').trim().toUpperCase()
    if (label === 'KCT') return -1
    if (label === 'KKKNT') return -2
    const m = /^(\d+(?:\.\d+)?)%$/.exec(label)
    return m ? Number(m[1]) : null
}
function amountDiff(out: Prisma.Decimal.Value, sys: Prisma.Decimal.Value, tolerance: number) {
    // Hóa đơn điều chỉnh giảm: MISA có thể ghi số âm, hệ thống lưu dương kèm chiều.
    return new D(out).abs().minus(new D(sys).abs()).abs().gt(tolerance)
}

export function compare(
    out: Pick<OutputInvoice, 'issued' | 'buyerTax' | 'currency' | 'net' | 'vat' | 'total' | 'status' | 'sourceStatus'> & { payload: unknown },
    si: SystemInvoice,
) {
    const diffs: Diff[] = []
    const r = out.payload as Row
    const info: Row = r.InfoND123 && typeof r.InfoND123 === 'object' ? r.InfoND123 : {}
    const push = (kind: string, label: string, system: string | null, cqt: string | null) => diffs.push({ kind, label, system, cqt })

    if (si.status !== SalesInvoiceStatus.ISSUED && si.status !== SalesInvoiceStatus.REPLACED && si.status !== SalesInvoiceStatus.CANCELLED)
        push('ISSUE', 'Trạng thái phát hành', SYSTEM_STATUS[si.status], 'Đã có trên CQT')
    if (out.status === 'DELETED') push('DELETED', 'Trên MISA', SYSTEM_STATUS[si.status], 'Đã xóa')
    if (out.status === 'REJECTED')
        push('REJECTED', 'CQT từ chối', SYSTEM_STATUS[si.status], String(info.ResonRejectText || 'Không đủ điều kiện cấp mã'))

    const s = out.sourceStatus
    if (s && CQT_STATUS[s]) {
        const corrected = si.corrections.some((x) => x.documentType === SalesInvoiceDocumentType.ADJUSTMENT)
        const off =
            (s === 4) !== (si.status === SalesInvoiceStatus.REPLACED) ||
            (s === 6) !== (si.status === SalesInvoiceStatus.CANCELLED) ||
            (s === 5 && !corrected)
        if (off) push('STATUS', 'Trạng thái hóa đơn', SYSTEM_STATUS[si.status] + (corrected ? ' (có điều chỉnh)' : ''), CQT_STATUS[s])
    }
    const nature = int(info.Nature) ?? (s && s <= 3 ? s : null)
    if (nature && DOC_TYPE[nature] && DOC_TYPE[nature] !== si.documentType)
        push('TYPE', 'Loại hóa đơn', DOC_LABEL[si.documentType], DOC_LABEL[DOC_TYPE[nature]])

    if (day(out.issued) !== day(si.invoiceDate)) push('DATE', 'Ngày hóa đơn', day(si.invoiceDate), day(out.issued))
    if (tax(out.buyerTax) !== tax(si.buyerTaxCode ?? ''))
        push('BUYER_TAX', 'MST người mua', si.buyerTaxCode || '(trống)', out.buyerTax || '(trống)')

    if (out.currency !== si.currency.trim()) push('CURRENCY', 'Loại tiền', si.currency, out.currency)
    else {
        const net = si.grandTotal.minus(si.taxTotal)
        if (amountDiff(out.net, net, 1)) push('NET', 'Tiền trước thuế', vn(net), vn(out.net))
        if (amountDiff(out.vat, si.taxTotal, 1)) push('VAT', 'Tiền thuế', vn(si.taxTotal), vn(out.vat))
        if (amountDiff(out.total, si.grandTotal, 1)) push('TOTAL', 'Tổng tiền', vn(si.grandTotal), vn(out.total))
    }

    // Dòng ghi chú (tính chất 4) không phải hàng hóa.
    const items: Row[] = (Array.isArray(r.Items) ? r.Items : []).filter((x: Row) => x && int(x.Kind) !== 4)
    if (items.length !== si.lines.length) push('LINES', 'Số dòng hàng', String(si.lines.length), String(items.length))
    else
        items.forEach((item, i) => {
            const line = si.lines[i]
            const at = 'Dòng ' + (i + 1) + ' – '
            if (/^-?\d+(\.\d+)?$/.test(String(item.Quantity)) && amountDiff(String(item.Quantity), line.qty, 0.001))
                push('LINE_QTY', at + 'số lượng', vn(line.qty), vn(String(item.Quantity)))
            if (/^-?\d+(\.\d+)?$/.test(String(item.UnitPrice)) && amountDiff(String(item.UnitPrice), line.unitPrice, 0.01))
                push('LINE_PRICE', at + 'đơn giá', vn(line.unitPrice), vn(String(item.UnitPrice)))
            const mine = rateCode(line.taxRateName)
            const theirs =
                int(item.VatRate) ?? (Number.isFinite(Number(item.VatRate)) && item.VatRate !== null ? Number(item.VatRate) : null)
            if (mine !== null && theirs !== null && mine !== theirs)
                push('LINE_VAT', at + 'thuế suất', line.taxRateName, theirs === -1 ? 'KCT' : theirs === -2 ? 'KKKNT' : theirs + '%')
        })
    return diffs
}

/** Có cần người xem không: lệch, chưa khớp, hoặc CQT báo bất thường. */
export function needsReview(match: string, status: string) {
    return match !== 'MATCHED' || ['DELETED', 'REJECTED', 'SELLER'].includes(status)
}
export function stateHash(o: { match: string; status: string; sourceStatus: number | null; processing: number | null }, diffs: Diff[]) {
    return createHash('sha256')
        .update(JSON.stringify([o.match, o.status, o.sourceStatus, o.processing, diffs]))
        .digest('hex')
}

type Scope = Pick<InputInvoiceConnection, 'legalEntityId' | 'environment'>
async function findSystem(db: Db, scope: Scope, row: OutputInvoice) {
    const source = { legalEntityId: scope.legalEntityId, misaEnvironment: scope.environment, misaMock: false }
    if (row.status === 'SELLER') return null
    if (row.transId) {
        const byTrans = await db.salesInvoice.findMany({
            where: { ...source, misaTransactionId: row.transId },
            select: systemSelect,
            take: 2,
        })
        if (byTrans.length) return byTrans.length === 1 ? byTrans[0] : null
    }
    const no = numberKey(row.invoiceNo)
    if (!no || !serialKey(row.series)) return null
    const candidates = await db.salesInvoice.findMany({
        where: { ...source, misaInvoiceNo: { endsWith: no } },
        select: systemSelect,
    })
    const exact = candidates.filter((x) => numberKey(x.misaInvoiceNo) === no && serialKey(x.misaSerial) === serialKey(row.series))
    return exact.length === 1 ? exact[0] : null
}

export async function matchOne(db: Db, scope: Scope, row: OutputInvoice) {
    let si = await findSystem(db, scope, row)
    let diffs: Diff[] = []
    if (si) {
        const other = await db.outputInvoice.findFirst({ where: { salesInvoiceId: si.id, id: { not: row.id } }, select: { id: true } })
        if (other) {
            // Hai bản trên CQT cùng trỏ một hóa đơn hệ thống: giữ liên kết cũ, báo trùng ở bản này.
            diffs = [
                { kind: 'DUPLICATE', label: 'Trùng hóa đơn', system: 'Đã khớp với bản CQT khác', cqt: row.series + ' / ' + row.invoiceNo },
            ]
            si = null
        } else diffs = compare(row, si)
    }
    return settle(db, row, si?.id ?? null, diffs)
}

/** Ghi kết quả khớp: trạng thái, chỗ lệch, mã băm để biết người đã xem bản này chưa. */
async function settle(db: Db, row: OutputInvoice, salesInvoiceId: string | null, diffs: Diff[]) {
    const match = !salesInvoiceId ? 'ONLY_CQT' : diffs.length ? 'MISMATCH' : 'MATCHED'
    const hash = createHash('sha256')
        .update(
            JSON.stringify([
                stateHash({ ...row, match }, diffs),
                salesInvoiceId,
                row.transId,
                row.series,
                row.invoiceNo,
                row.issued,
                row.buyerTax,
                row.sellerTax,
                row.currency,
                row.net,
                row.vat,
                row.total,
                row.cqtCode,
                (row.payload as Row).Items,
            ]),
        )
        .digest('hex')
    const attention = needsReview(match, row.status) && row.reviewHash !== hash
    return db.outputInvoice.update({
        where: { id: row.id, updatedAt: row.updatedAt },
        data: { salesInvoiceId, match, discrepancies: diffs, matchedAt: new Date(), hash, attention },
        select: { id: true, match: true },
    })
}

/**
 * Nguồn Phát hành: bản XML tải theo mã giao dịch của chính hóa đơn hệ thống, nên luôn biết hóa đơn nào.
 * Ngoài các mục như Bot, kiểm thêm số / ký hiệu và mã CQT (ký hiệu bắt đầu bằng C là hóa đơn có mã).
 */
export function issuerDiffs(row: Parameters<typeof compare>[0] & Pick<OutputInvoice, 'invoiceNo' | 'series' | 'cqtCode'>, si: SystemInvoice) {
    const diffs = compare(row, si)
    if (numberKey(row.invoiceNo) !== numberKey(si.misaInvoiceNo) || serialKey(row.series) !== serialKey(si.misaSerial))
        diffs.push({
            kind: 'NUMBER',
            label: 'Ký hiệu / số hóa đơn',
            system: [si.misaSerial, si.misaInvoiceNo].filter(Boolean).join(' / ') || '(trống)',
            cqt: [row.series, row.invoiceNo].filter(Boolean).join(' / ') || '(trống)',
        })
    if (/^C/i.test(serialKey(row.series)) && !row.cqtCode) diffs.push({ kind: 'CQT_CODE', label: 'Mã CQT', system: 'Hóa đơn có mã', cqt: 'Chưa có mã' })
    return diffs
}

export async function matchIssuer(db: Db, row: OutputInvoice) {
    if (row.source !== 'ISSUER' || !row.salesInvoiceId) throw new BadRequestException('Không phải bản đối chiếu từ Phát hành.')
    const si = await db.salesInvoice.findUniqueOrThrow({ where: { id: row.salesInvoiceId }, select: systemSelect })
    return settle(db, row, si.id, issuerDiffs(row, si))
}

/** Khớp lại bản Phát hành khi hóa đơn hệ thống đổi sau lần khớp trước — dùng XML đã lưu, không tải lại. */
export async function rematchIssuer(db: Db, ids: string[] = []) {
    const stale = await db.$queryRaw<{ id: string }[]>`
        SELECT o."id" FROM "OutputInvoice" o JOIN "SalesInvoice" s ON s."id" = o."salesInvoiceId"
        WHERE o."source" = 'ISSUER' AND (o."matchedAt" IS NULL OR s."updatedAt" > o."matchedAt")`
    const rows = await db.outputInvoice.findMany({ where: { source: 'ISSUER', id: { in: [...ids, ...stale.map((x) => x.id)] } } })
    for (const row of rows) await matchIssuer(db, row)
    return rows.length
}

/**
 * Khớp lại: các bản vừa đồng bộ, các bản chưa khớp / còn lệch, và các bản mà hóa đơn hệ thống
 * đã đổi sau lần khớp trước (VD vừa lập hóa đơn thay thế trong hệ thống).
 */
export async function rematch(db: Db, connectionId: string, externalIds: string[] = []) {
    const c = await db.inputInvoiceConnection.findUniqueOrThrow({
        where: { id: connectionId },
        select: { legalEntityId: true, environment: true },
    })
    const stale = await db.$queryRaw<{ id: string }[]>`
        SELECT o."id" FROM "OutputInvoice" o JOIN "SalesInvoice" s ON s."id" = o."salesInvoiceId"
        WHERE o."connectionId" = ${connectionId}::uuid AND (o."matchedAt" IS NULL OR s."updatedAt" > o."matchedAt"
          OR s."misaEnvironment"::text IS DISTINCT FROM ${c.environment} OR s."misaMock" IS DISTINCT FROM false)`
    const rows = await db.outputInvoice.findMany({
        where: {
            connectionId,
            OR: [{ externalId: { in: externalIds } }, { match: { not: 'MATCHED' } }, { id: { in: stale.map((x) => x.id) } }],
        },
    })
    for (const row of rows) await matchOne(db, c, row)
    return rows.length
}

/**
 * Hóa đơn hệ thống đã phát hành nhưng chưa thấy trên CQT. Chỉ tính tới 2 ngày trước lần đồng bộ
 * gần nhất để CQT kịp cấp mã, và chỉ với kết nối thật.
 */
export async function missingOnCqt(
    db: Db,
    c: Pick<InputInvoiceConnection, 'legalEntityId' | 'environment' | 'fromDate' | 'lastOutSync'>,
    page = 1,
    size = 25,
) {
    if (c.environment !== 'PRODUCTION' || !c.lastOutSync) return { until: null, items: [], total: 0 }
    const until = isoDay(new Date(c.lastOutSync.getTime() - 2 * 86400000))
    if (until < c.fromDate) return { until: null, items: [], total: 0 }
    const where: Prisma.SalesInvoiceWhereInput = {
        legalEntityId: c.legalEntityId,
        misaEnvironment: 'PRODUCTION',
        misaMock: false,
        status: { in: [SalesInvoiceStatus.ISSUED, SalesInvoiceStatus.REPLACED] },
        issuedAt: { not: null },
        invoiceDate: { gte: new Date(c.fromDate), lte: new Date(until) },
        cqt: null,
    }
    const total = await db.salesInvoice.count({ where })
    if (!size || !total) return { until, items: [], total }
    const items = await db.salesInvoice.findMany({
        where,
        select: {
            id: true,
            invoiceNoInternal: true,
            misaInvoiceNo: true,
            misaSerial: true,
            invoiceDate: true,
            buyerName: true,
            grandTotal: true,
            status: true,
            salesOrder: { select: { id: true, orderNo: true } },
            withdrawalRequest: { select: { id: true, requestNo: true } },
        },
        orderBy: [{ invoiceDate: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * size,
        take: size,
    })
    return { until, items, total }
}
