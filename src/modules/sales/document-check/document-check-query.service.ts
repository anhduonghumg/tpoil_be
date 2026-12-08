import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { DocumentCheckKind, Prisma } from '@prisma/client'
import * as ExcelJS from 'exceljs'
import * as XLSX from 'xlsx'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { DocumentCheckService, monthPeriod } from './document-check.service'

export type DocumentCheckTab = 'incomplete' | 'complete' | 'all'
/** Lọc tình trạng: chưa in, đã in chưa gửi, gửi quá hạn chưa nhận, khác nội dung, in lại nhiều lần, chờ / lệch xác nhận. */
export type DocumentCheckStatusFilter = 'unprinted' | 'unmailed' | 'overdue' | 'stale' | 'reprinted' | 'unconfirmed' | 'mismatch'

export type DocumentCheckListQuery = {
    tab?: DocumentCheckTab
    /** Tháng YYYY-MM (từ – đến); trống = mọi tháng. */
    monthFrom?: string
    monthTo?: string
    keyword?: string
    customerPartyId?: string
    salesOwnerEmpId?: string
    accountingOwnerEmpId?: string
    status?: DocumentCheckStatusFilter
    /** Gửi thư quá bao nhiêu ngày chưa nhận thì coi là quá hạn (mặc định 30). */
    overdueDays?: number
    page?: number
    pageSize?: number
}

const EXPORT_LIMIT = 5000
const KIND_LABEL: Record<DocumentCheckKind, string> = { LOT_ORDER: 'Đơn lô', RETAIL_ORDER: 'Đơn lẻ', DELIVERY_STATEMENT: 'Bảng kê giao nhận' }

/** Một dòng file Excel "Danh sách chứng từ" cũ, đã đọc và khớp khách. */
export type LegacyImportRow = {
    rowNo: number
    companyName: string
    partnerCode: string
    month: string
    lot: string
    retail: string
    delivery: string
    consignment: string
    statusText: string
    printStatus: string
    manager: string
    accountant: string
    printer: string
    mailedAt: string | null
    receivedAt: string | null
    note: string
    customerPartyId: string | null
    customerCode: string | null
    error?: string
}

const fold = (value: string) =>
    value
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .replace(/[^a-zA-Z0-9]+/g, '')
        .toLowerCase()

/** Ngày trong file Excel: số ngày kiểu Excel, Date, hoặc dd/mm/yyyy → YYYY-MM-DD. */
function excelDay(value: unknown): string | null {
    if (value == null || value === '') return null
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10)
    if (typeof value === 'number' && value > 20000 && value < 80000) {
        return new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86_400_000).toISOString().slice(0, 10)
    }
    const match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(String(value).trim())
    if (match) return `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`
    return null
}

/** "05-2025", "5/2025", "2025-05" → "2025-05". */
function excelMonth(value: unknown): string | null {
    if (value instanceof Date) return value.toISOString().slice(0, 7)
    const text = String(value ?? '').trim()
    const valid = (year: string, month: string) => (Number(month) >= 1 && Number(month) <= 12 ? `${year}-${month.padStart(2, '0')}` : null)
    let match = /^(\d{1,2})[/.-](\d{4})$/.exec(text)
    if (match) return valid(match[2], match[1])
    match = /^(\d{4})[/.-](\d{1,2})$/.exec(text)
    if (match) return valid(match[1], match[2])
    return null
}

/**
 * Màn Theo dõi chứng từ: danh sách bộ chứng từ tháng (lọc, đếm theo tab), xuất Excel cùng cột với file cũ, nhập file
 * Excel "Danh sách chứng từ" cũ ở mức khách × tháng.
 */
@Injectable()
export class DocumentCheckQueryService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly check: DocumentCheckService,
    ) {}

    // ---------- Danh sách ----------

    async list(query: DocumentCheckListQuery) {
        const tab = query.tab ?? 'incomplete'
        const base = this.where(query)
        const page = Math.max(1, query.page ?? 1)
        const pageSize = Math.min(500, Math.max(1, query.pageSize ?? 50))
        const where = { AND: [base, this.tabWhere(tab)] }
        const [rows, total, incomplete, complete, all] = await Promise.all([
            this.prisma.documentCheckSet.findMany({
                where,
                orderBy: [{ month: 'desc' }, { customer: { code: 'asc' } }],
                skip: (page - 1) * pageSize,
                take: pageSize,
                include: this.include,
            }),
            this.prisma.documentCheckSet.count({ where }),
            this.prisma.documentCheckSet.count({ where: { AND: [base, this.tabWhere('incomplete')] } }),
            this.prisma.documentCheckSet.count({ where: { AND: [base, this.tabWhere('complete')] } }),
            this.prisma.documentCheckSet.count({ where: base }),
        ])
        return { total, counts: { incomplete, complete, all }, items: await this.present(rows) }
    }

    /** Sửa ghi chú của bộ (cột Ghi chú như file Excel). */
    async updateNote(setId: string, note: string | null) {
        const found = await this.prisma.documentCheckSet.findUnique({ where: { id: setId }, select: { id: true } })
        if (!found) throw new NotFoundException({ code: 'DOCUMENT_SET_NOT_FOUND', message: 'Không thấy bộ chứng từ.' })
        return this.prisma.documentCheckSet.update({ where: { id: setId }, data: { note: note?.trim() || null }, select: { id: true, note: true } })
    }

    private readonly include = {
        customer: { select: { id: true, code: true, name: true } },
        salesOwner: { select: { fullName: true, code: true } },
        accountingOwner: { select: { fullName: true, code: true } },
        documentOwner: { select: { fullName: true, code: true } },
        items: {
            where: { active: true },
            select: { kind: true, complete: true, completeChannel: true, printCount: true, mailedAt: true, lastPrintedById: true, stale: true },
        },
    } satisfies Prisma.DocumentCheckSetInclude

    private async present(rows: Prisma.DocumentCheckSetGetPayload<{ include: DocumentCheckQueryService['include'] }>[]) {
        const users = await this.check.userNames([...rows.flatMap((row) => row.items.map((item) => item.lastPrintedById)), ...rows.map((row) => row.accountantById)])
        return rows.map(({ items, customer, legacy, salesOwner, accountingOwner, documentOwner, ...set }) => {
            // Rê chuột vào ô tiến độ: đủ bằng giấy / ký số, đã gửi chờ nhận, chưa in.
            const breakdown = (kind: DocumentCheckKind) => {
                const list = items.filter((item) => item.kind === kind)
                return {
                    paper: list.filter((item) => item.completeChannel === 'PAPER').length,
                    digital: list.filter((item) => item.completeChannel === 'DIGITAL').length,
                    waiting: list.filter((item) => !item.complete && item.mailedAt).length,
                    printed: list.filter((item) => !item.complete && !item.mailedAt && item.printCount > 0).length,
                    unprinted: list.filter((item) => !item.complete && item.printCount === 0).length,
                    stale: list.filter((item) => item.stale).length,
                }
            }
            const printers = [...new Set(items.map((item) => (item.lastPrintedById ? users.get(item.lastPrintedById) : null)).filter((name): name is string => !!name))]
            const legacyData = (legacy ?? null) as Record<string, string> | null
            return {
                ...set,
                month: set.month.toISOString().slice(0, 7),
                customer: { id: customer.id, code: customer.code, name: customer.name },
                // Tháng nhập từ file Excel cũ: giữ đúng tên ghi trong file.
                salesOwner: legacyData?.manager || (salesOwner ? (salesOwner.fullName ?? salesOwner.code) : null),
                accountingOwner: legacyData?.accountant || (accountingOwner ? (accountingOwner.fullName ?? accountingOwner.code) : null),
                printers: printers.length ? printers : legacyData?.printer ? [legacyData.printer] : [],
                documentOwner: documentOwner ? (documentOwner.fullName ?? documentOwner.code) : null,
                accountantBy: set.accountantById ? (users.get(set.accountantById) ?? null) : null,
                reprints: items.reduce((sum, item) => sum + Math.max(0, item.printCount - 1), 0),
                breakdown: { LOT_ORDER: breakdown('LOT_ORDER'), RETAIL_ORDER: breakdown('RETAIL_ORDER'), DELIVERY_STATEMENT: breakdown('DELIVERY_STATEMENT') },
                legacy: legacyData,
            }
        })
    }

    /** Đủ = kế toán xác nhận đủ, hoặc chưa xác nhận mà hệ thống tính đủ; tương tự cho chưa đủ. */
    private tabWhere(tab: DocumentCheckTab): Prisma.DocumentCheckSetWhereInput {
        if (tab === 'complete') return { OR: [{ accountantStatus: 'COMPLETE' }, { accountantStatus: null, autoStatus: 'COMPLETE' }] }
        if (tab === 'incomplete') return { OR: [{ accountantStatus: 'INCOMPLETE' }, { accountantStatus: null, autoStatus: 'INCOMPLETE' }] }
        return {}
    }

    private where(query: DocumentCheckListQuery): Prisma.DocumentCheckSetWhereInput {
        const and: Prisma.DocumentCheckSetWhereInput[] = []
        if (query.monthFrom) and.push({ month: { gte: monthPeriod(query.monthFrom).from } })
        if (query.monthTo) and.push({ month: { lte: monthPeriod(query.monthTo).from } })
        if (query.customerPartyId) and.push({ customerPartyId: query.customerPartyId })
        // Người phụ trách CỦA THÁNG ĐÓ (ghi trên bộ), không phải người phụ trách hiện tại của khách.
        if (query.salesOwnerEmpId) and.push({ salesOwnerEmpId: query.salesOwnerEmpId })
        if (query.accountingOwnerEmpId) and.push({ accountingOwnerEmpId: query.accountingOwnerEmpId })
        const keyword = query.keyword?.trim()
        if (keyword) {
            and.push({ customer: { OR: [{ code: { contains: keyword, mode: 'insensitive' } }, { name: { contains: keyword, mode: 'insensitive' } }] } })
        }
        const pending = { active: true, complete: false }
        switch (query.status) {
            case 'unprinted':
                and.push({ items: { some: { ...pending, printCount: 0 } } })
                break
            case 'unmailed':
                and.push({ items: { some: { ...pending, printCount: { gt: 0 }, mailedAt: null } } })
                break
            case 'overdue': {
                const cutoff = new Date(Date.now() - (query.overdueDays ?? 30) * 86_400_000)
                and.push({ items: { some: { ...pending, mailedAt: { lt: cutoff } } } })
                break
            }
            case 'stale':
                and.push({ staleCount: { gt: 0 } })
                break
            case 'reprinted':
                and.push({ items: { some: { active: true, printCount: { gt: 1 } } } })
                break
            case 'unconfirmed':
                and.push({ accountantStatus: null, autoStatus: { not: 'NONE' } })
                break
            case 'mismatch':
                and.push({ OR: [{ accountantStatus: 'COMPLETE', autoStatus: { not: 'COMPLETE' } }, { accountantStatus: 'INCOMPLETE', autoStatus: 'COMPLETE' }] })
                break
        }
        return and.length ? { AND: and } : {}
    }

    // ---------- Xuất Excel ----------

    /** Cùng cột với file "Danh sách chứng từ" cũ (thêm số lần in lại); tiến độ dạng "đủ/tổng", "O" = không phát sinh. */
    async exportExcel(query: DocumentCheckListQuery) {
        const where = { AND: [this.where(query), this.tabWhere(query.tab ?? 'all')] }
        const count = await this.prisma.documentCheckSet.count({ where })
        if (count > EXPORT_LIMIT) {
            throw new BadRequestException({ code: 'EXPORT_TOO_LARGE', message: `Có ${count} bộ chứng từ, mỗi lần xuất tối đa ${EXPORT_LIMIT}. Hãy lọc theo tháng.` })
        }
        const rows = await this.present(
            await this.prisma.documentCheckSet.findMany({ where, orderBy: [{ month: 'desc' }, { customer: { code: 'asc' } }], include: this.include }),
        )
        const workbook = new ExcelJS.Workbook()
        const sheet = workbook.addWorksheet('Danh sách chứng từ')
        sheet.columns = [
            { header: 'STT', width: 6 },
            { header: 'Tên Công ty', width: 42 },
            { header: 'Đối tác', width: 16 },
            { header: 'Tháng phát sinh', width: 12 },
            { header: 'Đơn lô (1)', width: 11 },
            { header: 'Đơn lẻ (2)', width: 11 },
            { header: 'Bảng kê giao nhận (3)', width: 14 },
            { header: 'Trạng thái', width: 14 },
            { header: 'Kế toán xác nhận', width: 28 },
            { header: 'Người quản lý', width: 20 },
            { header: 'Kế toán', width: 20 },
            { header: 'In chứng từ', width: 20 },
            { header: 'Ngày gửi thư', width: 12 },
            { header: 'Ngày nhận thư', width: 12 },
            { header: 'Số lần in lại', width: 10 },
            { header: 'Ghi chú', width: 36 },
        ]
        const progress = (done: number, total: number) => (total ? `${done}/${total}` : 'O')
        const status = (row: (typeof rows)[number]) => {
            const value = row.accountantStatus ?? row.autoStatus
            return value === 'COMPLETE' ? 'Đã đủ' : value === 'INCOMPLETE' ? 'Chưa đủ' : 'Không phát sinh'
        }
        rows.forEach((row, index) => {
            const [year, month] = row.month.split('-')
            sheet.addRow([
                index + 1,
                row.customer.name,
                row.customer.code,
                `${month}-${year}`,
                progress(row.lotDone, row.lotTotal),
                progress(row.retailDone, row.retailTotal),
                progress(row.statementDone, row.statementTotal),
                status(row),
                row.accountantStatus ? `${row.accountantStatus === 'COMPLETE' ? 'Đủ' : 'Chưa đủ'} — ${row.accountantNote ?? ''}` : '',
                row.salesOwner ?? '',
                row.accountingOwner ?? '',
                row.printers.join(', '),
                row.mailedAt ?? null,
                row.receivedAt ?? null,
                row.reprints || '',
                row.note ?? '',
            ])
        })
        sheet.getRow(1).font = { bold: true }
        sheet.getColumn(13).numFmt = 'dd/mm/yyyy'
        sheet.getColumn(14).numFmt = 'dd/mm/yyyy'
        sheet.views = [{ state: 'frozen', ySplit: 1 }]
        const buffer = Buffer.from(await workbook.xlsx.writeBuffer())
        const tag = query.monthFrom && query.monthFrom === query.monthTo ? query.monthFrom : 'tong-hop'
        return { buffer, fileName: `danh-sach-chung-tu-${tag}.xlsx` }
    }

    // ---------- Nhập file Excel cũ ----------

    /** Đọc file cũ, khớp khách theo mã (bỏ tiền tố "B."), hoặc theo tên công ty. Chưa ghi gì. */
    async previewImport(buffer: Buffer): Promise<{ rows: LegacyImportRow[] }> {
        let table: unknown[][]
        try {
            const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false })
            table = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: '' })
        } catch {
            throw new BadRequestException({ code: 'IMPORT_FILE_INVALID', message: 'Không đọc được file Excel.' })
        }
        const headerIndex = table.findIndex((row) => row.some((cell) => fold(String(cell)) === 'doitac'))
        if (headerIndex < 0) throw new BadRequestException({ code: 'IMPORT_HEADER_MISSING', message: 'Không thấy dòng tiêu đề (cột "Đối tác").' })
        const header = table[headerIndex].map((cell) => fold(String(cell)))
        const col = (...names: string[]) => header.findIndex((cell) => names.some((name) => cell.startsWith(name)))
        const at = {
            company: col('tencongty'),
            partner: col('doitac'),
            month: col('thangphatsinh'),
            lot: col('donlo'),
            retail: col('donle'),
            delivery: col('bbgiaonhan', 'bangkegiaonhan'),
            consignment: col('bbguihang'),
            status: col('trangthai'),
            printStatus: col('trangthaiin'),
            manager: col('nguoiquanly'),
            accountant: col('ketoan'),
            printer: col('inchungtu'),
            mailed: col('ngayguithu'),
            received: col('ngaynhanthu'),
            note: col('ghichu'),
        }
        // "trangthai" cũng khớp "trangthaiin": lấy đúng cột đầu tiên tên đúng "trangthai".
        at.status = header.findIndex((cell) => cell === 'trangthai')
        const parties = await this.prisma.party.findMany({ where: { deletedAt: null }, select: { id: true, code: true, name: true } })
        const byCode = new Map(parties.map((p) => [fold(p.code), p]))
        const byName = new Map(parties.map((p) => [fold(p.name), p]))
        const text = (row: unknown[], index: number) => (index >= 0 ? String(row[index] ?? '').trim() : '')
        const rows: LegacyImportRow[] = []
        table.slice(headerIndex + 1).forEach((row, offset) => {
            const partnerCode = text(row, at.partner)
            const companyName = text(row, at.company)
            if (!partnerCode && !companyName) return
            const month = excelMonth(at.month >= 0 ? row[at.month] : '')
            const party = byCode.get(fold(partnerCode)) ?? byCode.get(fold(partnerCode.replace(/^B\./i, ''))) ?? byName.get(fold(companyName)) ?? null
            rows.push({
                rowNo: headerIndex + offset + 2,
                companyName,
                partnerCode,
                month: month ?? '',
                lot: text(row, at.lot).toUpperCase(),
                retail: text(row, at.retail).toUpperCase(),
                delivery: text(row, at.delivery).toUpperCase(),
                consignment: text(row, at.consignment).toUpperCase(),
                statusText: text(row, at.status),
                printStatus: excelDay(at.printStatus >= 0 ? row[at.printStatus] : '') ?? text(row, at.printStatus),
                manager: text(row, at.manager),
                accountant: text(row, at.accountant),
                printer: text(row, at.printer),
                mailedAt: excelDay(at.mailed >= 0 ? row[at.mailed] : ''),
                receivedAt: excelDay(at.received >= 0 ? row[at.received] : ''),
                note: text(row, at.note),
                customerPartyId: party?.id ?? null,
                customerCode: party?.code ?? null,
                error: month ? undefined : 'Tháng phát sinh không đọc được',
            })
        })
        return { rows }
    }

    /**
     * Ghi dữ liệu cũ vào bộ khách × tháng: X/O, người phụ trách, ngày gửi / nhận thư, ghi chú. "Đã đủ" thành kế toán xác
     * nhận đủ (ghi "Nhập từ Excel") nếu bộ chưa được xác nhận. Không đụng tới các tờ hệ thống tự lập.
     */
    async commitImport(rows: LegacyImportRow[], userId: string, fileName?: string) {
        let imported = 0
        let skipped = 0
        for (const row of rows) {
            if (!row.customerPartyId || !row.month) {
                skipped += 1
                continue
            }
            const month = monthPeriod(row.month).from
            const set = await this.prisma.documentCheckSet.upsert({
                where: { customerPartyId_month: { customerPartyId: row.customerPartyId, month } },
                create: { customerPartyId: row.customerPartyId, month },
                update: {},
            })
            const complete = fold(row.statusText) === 'dadu'
            const day = (value: string | null) => (value ? new Date(`${value}T00:00:00.000Z`) : null)
            const note = row.note.trim()
            await this.prisma.$transaction([
                this.prisma.documentCheckSet.update({
                    where: { id: set.id },
                    data: {
                        legacy: {
                            source: 'EXCEL',
                            fileName: fileName ?? null,
                            rowNo: row.rowNo,
                            lot: row.lot,
                            retail: row.retail,
                            delivery: row.delivery,
                            consignment: row.consignment,
                            statusText: row.statusText,
                            printStatus: row.printStatus,
                            manager: row.manager,
                            accountant: row.accountant,
                            printer: row.printer,
                        },
                        mailedAt: set.mailedAt ?? day(row.mailedAt),
                        receivedAt: set.receivedAt ?? day(row.receivedAt),
                        note: note && !(set.note ?? '').includes(note) ? [set.note, note].filter(Boolean).join('\n') : set.note,
                        ...(complete && !set.accountantStatus
                            ? { accountantStatus: 'COMPLETE', accountantNote: 'Nhập từ Excel "Danh sách chứng từ"', accountantById: userId, accountantAt: new Date() }
                            : {}),
                    },
                }),
                this.prisma.documentCheckEvent.create({
                    data: { setId: set.id, type: 'IMPORTED', userId, note: fileName ?? null, meta: { rowNo: row.rowNo, statusText: row.statusText } },
                }),
            ])
            imported += 1
        }
        return { imported, skipped }
    }

    /** Nhãn loại tờ (dùng cho ngăn chi tiết). */
    static kindLabel(kind: DocumentCheckKind) {
        return KIND_LABEL[kind]
    }
}
