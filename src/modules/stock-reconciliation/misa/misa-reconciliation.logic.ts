import { normCode, normInvoiceNo, type MisaLedgerRow } from './misa-ledger.parser'

/** Lệch dưới mức này (lít / đồng) coi như khớp: số MISA làm tròn. */
const QTY_TOLERANCE = 0.5

export type MoveKind =
    | 'RECEIPT' // phiếu nhập mua hàng
    | 'DELIVERY' // chuyến giao bán (đơn lẻ, rút lô, nội bộ)
    | 'SALE_RETURN' // khách trả lại
    | 'TRANSFER_IN'
    | 'TRANSFER_OUT'
    | 'ADJUSTMENT' // hao hụt / điều chỉnh tồn
    | 'OWNERSHIP' // chuyển chủ sở hữu
    | 'OPENING' // khai báo tồn đầu
    | 'OTHER'

/** Một dòng của thẻ kho NCC × kho: một chứng từ hệ thống × một mặt hàng. */
export type SystemMove = {
    key: string
    cardKey: string
    /** YYYY-MM-DD giờ VN. */
    date: string
    at: number
    kind: MoveKind
    productId: string
    inQty: number
    outQty: number
    docNo: string
    /** Mã đơn bán (B…/BH…) hoặc mã đơn mua (TM…/TE…). */
    orderNo: string
    plate: string
    driver: string
    partnerCode: string
    partnerName: string
    /** SINGLE / DAY_TRADE: lấy 1 lần; LOT: lấy nhiều lần. */
    orderKind: string | null
    /** Hóa đơn bán gắn với chuyến (theo dòng giao; không có thì theo đơn / lệnh rút). */
    invoices: Array<{ no: string; status: string }>
    /** Số hóa đơn mua của đơn mua (để ghép khi MISA không ghi mã đơn). */
    supplierInvoiceNos: string[]
    supplierTaxCode: string
    /** Mã NCC của thẻ (vd M.ANPH) — để nhận dòng hao hụt MISA ghi tên kho NCC. */
    cardSupplierCode: string
    warehouseName: string
}

/** Dòng hóa đơn bán của hệ thống, gom theo hóa đơn × mặt hàng. */
export type SystemInvoiceLine = {
    no: string
    serial: string
    date: string
    status: string
    customerCode: string
    customerName: string
    productId: string
    qty: number
    amount: number
}

export type MatchStatus = 'MATCHED' | 'VARIANCE' | 'NOT_IN_MISA' | 'NO_INVOICE' | 'NOT_TRACKED' | 'NO_LEDGER'

export type MoveResult = {
    status: MatchStatus
    note: string
    /** Số hóa đơn (bán hoặc mua) hiển thị ở cột "Số hóa đơn". */
    invoiceNos: string[]
    customerName: string
    /** Số lượng hai bên khi lệch / thiếu (null = bên đó không có). */
    systemQty?: number | null
    misaQty?: number | null
    /** Kết quả dựa trên hóa đơn: khóa "số HĐ|mặt hàng" trong bảng đối soát hóa đơn. */
    invoiceKeys?: string[]
    purchase: null | {
        supplierName: string
        taxCode: string
        productName: string
        uom: string
        qty: number
        unitPrice: number
        value: number
        returnQty: number
        returnValue: number
        orderCode: string
    }
}

export type InvoiceCheck = {
    /** "số HĐ chuẩn hóa|mặt hàng". */
    key: string
    invoiceNo: string
    productId: string
    productName: string
    customer: string
    date: string
    misaQty: number | null
    systemQty: number | null
    status: 'MATCHED' | 'VARIANCE' | 'MISA_ONLY' | 'SYSTEM_ONLY'
    note: string
}

export type UnmatchedMisa = {
    rowNo: number
    kind: MisaLedgerRow['kind']
    date: string
    docNo: string
    invoiceNo: string
    productCode: string
    productName: string
    qty: number
    value: number
    objectName: string
    description: string
    reason: string
}

const fmt = (qty: number) => new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 3 }).format(qty)
const same = (a: number, b: number) => Math.abs(a - b) < QTY_TOLERANCE
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
const pushTo = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
    const list = map.get(key)
    if (list) list.push(value)
    else map.set(key, [value])
}

/**
 * Ghép sổ MISA (một kho kế toán chung) với chứng từ kho của hệ thống (theo NCC × kho):
 * - Xuất bán: so theo hóa đơn × mặt hàng (MISA ghi số HĐ, hệ thống biết chuyến nào nằm trên HĐ nào).
 *   Hàng bán trả lại trừ vào HĐ tương ứng. Chuyến được gắn kết quả của HĐ của nó.
 * - Nhập mua: so theo mã đơn mua trong diễn giải MISA (dự phòng: số HĐ mua) × mặt hàng, cộng cả tháng.
 * - Chuyển kho nội bộ MISA (xuất cho cửa hàng của mình): so theo mã đơn bán × mặt hàng.
 * - Hao hụt: dòng xuất / nhập khác có mã NCC của thẻ trong diễn giải, cùng mặt hàng và số lượng.
 * Chuyển kho giữa các kho NCC và chuyển chủ sở hữu MISA không theo dõi (một kho chung).
 */
export function reconcileMisa(input: {
    ledger: MisaLedgerRow[]
    productOf: (misaCode: string) => string | null
    productName: (productId: string) => string
    moves: SystemMove[]
    invoiceLines: SystemInvoiceLine[]
    hasLedger: boolean
}) {
    const { ledger, productOf, moves } = input
    const results = new Map<string, MoveResult>()
    const usedRows = new Set<number>()
    const result = (move: SystemMove, patch: Partial<MoveResult> & Pick<MoveResult, 'status' | 'note'>) =>
        results.set(move.key, { invoiceNos: [], customerName: '', purchase: null, ...patch })

    const rowsOf = (kind: MisaLedgerRow['kind'] | Array<MisaLedgerRow['kind']>) =>
        ledger.filter((row) => (Array.isArray(kind) ? kind.includes(row.kind) : row.kind === kind))

    // ---------- Hóa đơn bán: MISA (XK − trả lại) so với dòng hóa đơn hệ thống ----------
    const misaInvoices = new Map<string, { rows: MisaLedgerRow[]; net: number }>()
    for (const row of rowsOf(['SALE', 'SALE_RETURN'])) {
        const productId = productOf(row.productCode)
        const invoice = normInvoiceNo(row.invoiceNo)
        if (!productId || !invoice) continue
        const key = `${invoice}|${productId}`
        const entry = misaInvoices.get(key) ?? { rows: [], net: 0 }
        entry.rows.push(row)
        entry.net += row.kind === 'SALE' ? row.outQty : -row.inQty
        misaInvoices.set(key, entry)
    }
    const systemInvoices = new Map<string, { lines: SystemInvoiceLine[]; qty: number }>()
    for (const line of input.invoiceLines) {
        const key = `${normInvoiceNo(line.no)}|${line.productId}`
        const entry = systemInvoices.get(key) ?? { lines: [], qty: 0 }
        entry.lines.push(line)
        if (line.status !== 'CANCELLED') entry.qty += line.qty
        systemInvoices.set(key, entry)
    }

    const invoiceChecks = new Map<string, InvoiceCheck>()
    for (const key of new Set([...misaInvoices.keys(), ...systemInvoices.keys()])) {
        const misa = misaInvoices.get(key)
        const system = systemInvoices.get(key)
        const [invoiceNo, productId] = key.split('|')
        const anyMisa = misa?.rows[0]
        const anySystem = system?.lines[0]
        const allCancelled = !!system && system.lines.every((line) => line.status === 'CANCELLED')
        let status: InvoiceCheck['status']
        let note = ''
        if (misa && system) {
            if (allCancelled && !same(misa.net, 0)) {
                status = 'VARIANCE'
                note = `HĐ đã hủy trên hệ thống nhưng MISA còn ${fmt(misa.net)}`
            } else if (same(misa.net, system.qty)) {
                status = 'MATCHED'
            } else {
                status = 'VARIANCE'
                note = `Lệch SL HĐ: hệ thống ${fmt(system.qty)} / MISA ${fmt(misa.net)}`
            }
        } else if (misa) {
            if (same(misa.net, 0)) continue // xuất rồi hủy / trả lại hết trên MISA: không còn gì để so
            status = 'MISA_ONLY'
            note = 'HĐ có trên MISA, hệ thống không có (xuất tay trên MISA?)'
        } else {
            if (allCancelled || !input.hasLedger) continue
            status = 'SYSTEM_ONLY'
            note = 'HĐ đã xuất trên hệ thống, sổ MISA tháng này chưa có'
        }
        invoiceChecks.set(key, {
            key,
            invoiceNo: anySystem?.no || anyMisa?.invoiceNo || invoiceNo,
            productId,
            productName: input.productName(productId),
            customer: anyMisa?.objectName || anySystem?.customerName || '',
            date: anyMisa?.date || anySystem?.date || '',
            misaQty: misa ? misa.net : null,
            systemQty: system ? system.qty : null,
            status,
            note,
        })
        if (misa && status !== 'MISA_ONLY') for (const row of misa.rows) usedRows.add(row.rowNo)
    }

    // ---------- Chuyển kho nội bộ MISA (theo mã đơn bán) ----------
    const misaTransfers = new Map<string, MisaLedgerRow[]>()
    for (const row of rowsOf('TRANSFER')) {
        const productId = productOf(row.productCode)
        if (productId && row.orderCode) pushTo(misaTransfers, `${normCode(row.orderCode)}|${productId}`, row)
    }
    const movesByOrder = new Map<string, SystemMove[]>()
    for (const move of moves) if (move.orderNo) pushTo(movesByOrder, `${normCode(move.orderNo)}|${move.productId}`, move)

    // ---------- Nhập mua: theo mã đơn mua, dự phòng theo số HĐ mua ----------
    const misaPurchases = new Map<string, MisaLedgerRow[]>()
    const misaPurchasesByInvoice = new Map<string, MisaLedgerRow[]>()
    for (const row of rowsOf(['PURCHASE', 'PURCHASE_RETURN'])) {
        const productId = productOf(row.productCode)
        if (!productId) continue
        if (row.orderCode) pushTo(misaPurchases, `${normCode(row.orderCode)}|${productId}`, row)
        if (row.invoiceNo) pushTo(misaPurchasesByInvoice, `${normInvoiceNo(row.invoiceNo)}|${productId}`, row)
    }
    const purchaseInfo = (rows: MisaLedgerRow[], move: SystemMove): MoveResult['purchase'] => {
        const bought = rows.filter((row) => row.kind === 'PURCHASE')
        const returned = rows.filter((row) => row.kind === 'PURCHASE_RETURN')
        const first = bought[0] ?? rows[0]
        const qty = sum(bought.map((row) => row.inQty))
        const value = sum(bought.map((row) => row.inValue))
        return {
            supplierName: first.objectName,
            taxCode: move.supplierTaxCode,
            productName: first.productName,
            uom: first.uom,
            qty,
            unitPrice: qty ? Math.round((value / qty) * 100) / 100 : first.unitPrice,
            value,
            returnQty: sum(returned.map((row) => row.outQty)),
            returnValue: sum(returned.map((row) => row.outValue)),
            orderCode: first.orderCode,
        }
    }

    // ---------- Hao hụt / xuất nhập khác ----------
    const otherRows = rowsOf(['OTHER_IN', 'OTHER_OUT'])

    // Tính trước tổng hệ thống theo mã đơn (một đơn có thể nằm ở nhiều thẻ / nhiều phiếu trong tháng).
    const systemByOrder = (orderNo: string, productId: string, field: 'inQty' | 'outQty') =>
        sum((movesByOrder.get(`${normCode(orderNo)}|${productId}`) ?? []).map((move) => move[field]))

    for (const move of moves) {
        if (move.kind === 'DELIVERY' || move.kind === 'SALE_RETURN') {
            // Xuất cho cửa hàng nội bộ: MISA ghi chuyển kho theo mã đơn, không có hóa đơn.
            const transfer = move.orderNo ? misaTransfers.get(`${normCode(move.orderNo)}|${move.productId}`) : undefined
            if (transfer) {
                const misaQty = sum(transfer.map((row) => row.outQty - row.inQty))
                const systemQty = systemByOrder(move.orderNo, move.productId, 'outQty') - systemByOrder(move.orderNo, move.productId, 'inQty')
                for (const row of transfer) usedRows.add(row.rowNo)
                result(move, same(misaQty, systemQty)
                    ? { status: 'MATCHED', note: '', invoiceNos: [...new Set(transfer.map((row) => row.docNo))] }
                    : { status: 'VARIANCE', note: `Lệch SL chuyển kho nội bộ đơn ${move.orderNo}: hệ thống ${fmt(systemQty)} / MISA ${fmt(misaQty)}`, invoiceNos: [...new Set(transfer.map((row) => row.docNo))], systemQty, misaQty })
                continue
            }
            const live = move.invoices.filter((invoice) => invoice.status !== 'CANCELLED')
            if (!live.length) {
                result(move, { status: 'NO_INVOICE', note: move.invoices.length ? 'HĐ của chuyến đã hủy, chưa xuất lại' : 'Chưa xuất hóa đơn', systemQty: move.outQty - move.inQty, misaQty: null })
                continue
            }
            const checks = live.map((invoice) => invoiceChecks.get(`${normInvoiceNo(invoice.no)}|${move.productId}`))
            const misaGroups = live.map((invoice) => misaInvoices.get(`${normInvoiceNo(invoice.no)}|${move.productId}`)).filter(Boolean)
            const customerName = misaGroups[0]?.rows[0]?.objectName ?? ''
            const invoiceNos = live.map((invoice) => invoice.no)
            const invoiceKeys = live.map((invoice) => `${normInvoiceNo(invoice.no)}|${move.productId}`)
            if (!input.hasLedger) {
                result(move, { status: 'NO_LEDGER', note: '', invoiceNos, customerName })
                continue
            }
            const variance = checks.find((check) => check?.status === 'VARIANCE')
            const missing = checks.some((check) => !check || check.status === 'SYSTEM_ONLY')
            if (variance) {
                result(move, {
                    status: 'VARIANCE', note: `HĐ ${variance.invoiceNo}: ${variance.note}`, invoiceNos, customerName, invoiceKeys,
                    systemQty: variance.systemQty, misaQty: variance.misaQty,
                })
            } else if (missing) {
                result(move, {
                    status: 'NOT_IN_MISA', note: `HĐ ${invoiceNos.join(', ')} chưa có trên sổ MISA tháng này`, invoiceNos, customerName, invoiceKeys,
                    systemQty: move.outQty - move.inQty, misaQty: null,
                })
            } else {
                result(move, { status: 'MATCHED', note: '', invoiceNos, customerName, invoiceKeys })
            }
            continue
        }

        if (move.kind === 'RECEIPT') {
            if (!input.hasLedger) {
                result(move, { status: 'NO_LEDGER', note: '' })
                continue
            }
            let rows = move.orderNo ? misaPurchases.get(`${normCode(move.orderNo)}|${move.productId}`) : undefined
            let via = 'mã đơn'
            if (!rows?.length) {
                rows = move.supplierInvoiceNos.flatMap((no) => misaPurchasesByInvoice.get(`${normInvoiceNo(no)}|${move.productId}`) ?? [])
                via = 'số HĐ mua'
            }
            if (!rows.length) {
                result(move, { status: 'NOT_IN_MISA', note: 'Phiếu nhập chưa có trên sổ MISA (không thấy mã đơn mua / số HĐ mua)', systemQty: move.inQty - move.outQty, misaQty: null })
                continue
            }
            for (const row of rows) usedRows.add(row.rowNo)
            const misaQty = sum(rows.map((row) => row.inQty - row.outQty))
            const systemQty = systemByOrder(move.orderNo, move.productId, 'inQty') - systemByOrder(move.orderNo, move.productId, 'outQty')
            const invoiceNos = [...new Set(rows.map((row) => row.invoiceNo).filter(Boolean))]
            const purchase = purchaseInfo(rows, move)
            result(move, same(misaQty, systemQty) || via === 'số HĐ mua'
                ? { status: 'MATCHED', note: via === 'số HĐ mua' ? 'Ghép theo số HĐ mua (MISA không ghi mã đơn)' : '', invoiceNos, purchase }
                : { status: 'VARIANCE', note: `Lệch SL nhập đơn ${move.orderNo}: hệ thống ${fmt(systemQty)} / MISA ${fmt(misaQty)}`, invoiceNos, purchase, systemQty, misaQty })
            continue
        }

        if (move.kind === 'ADJUSTMENT') {
            if (!input.hasLedger) {
                result(move, { status: 'NO_LEDGER', note: '' })
                continue
            }
            const qty = move.inQty || move.outQty
            const supplierCode = move.cardSupplierCode ? normCode(move.cardSupplierCode) : ''
            const hit = otherRows.find((row) =>
                !usedRows.has(row.rowNo) &&
                productOf(row.productCode) === move.productId &&
                same(move.outQty ? row.outQty : row.inQty, qty) &&
                (!supplierCode || normCode(row.description).includes(supplierCode)),
            )
            if (hit) {
                usedRows.add(hit.rowNo)
                result(move, { status: 'MATCHED', note: '', invoiceNos: [hit.docNo] })
            } else {
                result(move, { status: 'NOT_IN_MISA', note: 'Điều chỉnh / hao hụt chưa thấy trên sổ MISA', systemQty: qty, misaQty: null })
            }
            continue
        }

        result(move, {
            status: 'NOT_TRACKED',
            note: move.kind === 'TRANSFER_IN' || move.kind === 'TRANSFER_OUT'
                ? 'Chuyển giữa các kho NCC: MISA chỉ có một kho chung nên không ghi'
                : move.kind === 'OWNERSHIP' ? 'Chuyển chủ sở hữu: MISA không ghi' : '',
        })
    }

    // ---------- Dòng MISA không ghép được ----------
    const reasons: Record<MisaLedgerRow['kind'], string> = {
        SALE: 'HĐ có trên MISA, hệ thống không có (xuất tay trên MISA?)',
        SALE_RETURN: 'Trả lại / hủy HĐ không ghép được với HĐ hệ thống',
        PURCHASE: 'Nhập mua không có phiếu nhập trên hệ thống (mã đơn / số HĐ mua)',
        PURCHASE_RETURN: 'Trả lại hàng mua không ghép được',
        TRANSFER: 'Chuyển kho nội bộ không có chuyến tương ứng trên hệ thống',
        OTHER_IN: 'Nhập khác: hệ thống không có điều chỉnh tương ứng',
        OTHER_OUT: 'Xuất khác (hao hụt…): hệ thống không có điều chỉnh tương ứng',
    }
    const unmatched: UnmatchedMisa[] = []
    for (const row of ledger) {
        if (usedRows.has(row.rowNo)) continue
        const productId = productOf(row.productCode)
        const sale = row.kind === 'SALE' || row.kind === 'SALE_RETURN'
        // Dòng HĐ bán đã nằm ở bảng đối soát hóa đơn (kể cả "chỉ có trên MISA") hoặc xuất rồi hủy hết: không kê lại.
        if (sale && productId && normInvoiceNo(row.invoiceNo)) continue
        unmatched.push({
            rowNo: row.rowNo,
            kind: row.kind,
            date: row.date,
            docNo: row.docNo,
            invoiceNo: row.invoiceNo,
            productCode: row.productCode,
            productName: row.productName,
            qty: row.inQty || row.outQty,
            value: row.inValue || row.outValue,
            objectName: row.objectName,
            description: row.description,
            reason: productId ? reasons[row.kind] : `Mã hàng MISA "${row.productCode}" chưa ghép với hàng của hệ thống`,
        })
    }

    return { results, invoiceChecks: [...invoiceChecks.values()], unmatched }
}
