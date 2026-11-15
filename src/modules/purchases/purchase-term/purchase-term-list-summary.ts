/**
 * Tóm tắt hồ sơ TERM cho màn danh sách: 6 mục chính của bộ hồ sơ 17 mục (cùng quy tắc với
 * panel "Danh sách hồ sơ" ở trang chi tiết) + số tiền đã trả NCC.
 * Nhận dữ liệu đã qua PurchaseTermMapper.toOrderDetail (cùng dạng frontend đang dùng).
 */

export type TermKeyDocState = 'ok' | 'pending' | 'na'
export type TermKeyDoc = { state: TermKeyDocState; hint: string }
export type TermKeyDocs = {
    payL1: TermKeyDoc
    delivery: TermKeyDoc
    invoiceL1: TermKeyDoc
    pricing: TermKeyDoc
    invoiceAdj: TermKeyDoc
    settlement: TermKeyDoc
}

const num = (v: unknown) => Number(v ?? 0) || 0
const ty = (v: number) => `${(v / 1e9).toLocaleString('vi-VN', { maximumFractionDigits: 2 })} tỷ`
const liveItem = (item: any) => item.status !== 'CANCELLED' && item.status !== 'FAILED'
const itemPaid = (item: any) => num(item.paidAmountVnd ?? (item.status === 'PAID' ? item.amountVnd : 0))

export function termListSummary(d: any): { keyDocs: TermKeyDocs; payable: number | null; netPaid: number } {
    const stages = (d.pricingRuns ?? []).flatMap((run: any) => run.stages ?? [])
    const stage = (type: string) => stages.find((s: any) => s.stageType === type) ?? null
    const estimate = stage('ESTIMATE')
    const bill = stage('BILL_NORMALIZE')
    const final = stage('FINAL')
    const latest = final ?? bill ?? estimate

    const files = (no: number) => (d.dossierFiles ?? []).filter((f: any) => f.itemNo === no).length
    const mark = (no: number) => (d.dossierItems ?? []).find((x: any) => x.itemNo === no)

    // ===== Tiền =====
    const adjustments = (d.termSettlementAdjustments ?? []).filter((a: any) => a.status !== 'CANCELLED')
    const settlement = [...adjustments].sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] ?? null
    const requests = (d.termPaymentRequests ?? []).filter((r: any) => r.status !== 'CANCELLED')
    const settleReqIds = new Set(adjustments.map((a: any) => a.paymentRequestId).filter(Boolean))
    const l1Requests = requests.filter((r: any) => !settleReqIds.has(r.id))
    const paidOf = (rows: any[]) => rows.flatMap((r: any) => r.batchItems ?? []).filter(liveItem).reduce((t: number, i: any) => t + itemPaid(i), 0)
    const l1Requested = l1Requests.reduce((t: number, r: any) => t + num(r.amountVnd), 0)
    const l1Paid = paidOf(l1Requests)

    const batchPaid = paidOf(requests)
    const instructionPaid = (d.termBankInstructions ?? []).filter((b: any) => b.status === 'MATCHED').reduce((t: number, b: any) => t + num(b.amountVnd), 0)
    const refunded = adjustments
        .filter((a: any) => a.adjustmentType === 'REFUND' && a.status === 'CONFIRMED')
        .reduce((t: number, a: any) => t + num(a.receivedAmountVnd), 0)
    const netPaid = Math.max(batchPaid, instructionPaid) - refunded

    // (5) Thanh toán L1: ngân hàng đã chi đủ các đề nghị theo đơn đặt hàng.
    const payL1: TermKeyDoc =
        l1Paid > 0 && l1Paid >= l1Requested - 1
            ? { state: 'ok', hint: `Đã chi ${ty(l1Paid)}` }
            : l1Paid > 0
              ? { state: 'pending', hint: `Đã chi ${ty(l1Paid)} / ${ty(l1Requested)}` }
              : l1Requests.length
                ? { state: 'pending', hint: `Đã đề nghị ${ty(l1Requested)}, chưa chi` }
                : { state: 'pending', hint: 'Chưa đề nghị thanh toán' }

    // (10) Giao nhận tại kho.
    const confirmed = (d.receipts ?? []).filter((r: any) => r.status === 'CONFIRMED')
    const tankQty = confirmed.reduce((t: number, r: any) => t + num(r.tankQty ?? r.qty), 0)
    const delivery: TermKeyDoc = confirmed.length
        ? { state: 'ok', hint: `${confirmed.length} phiếu · ${tankQty.toLocaleString('vi-VN')} L` }
        : { state: 'pending', hint: (d.receipts ?? []).some((r: any) => r.status !== 'VOID') ? 'Phiếu nháp, chưa xác nhận' : 'Chưa giao nhận' }

    // Hải Linh không có bảng tạm tính: giá tạm là đơn đặt hàng (giá bán lẻ − chiết khấu tạm tính).
    const haiLinh = d.pricingMethod === 'HAI_LINH'
    const orderDocTotal = num((d.termOrderDocuments ?? []).find((doc: any) => doc.status === 'ACTIVE')?.totalAmountVnd) || null

    // (8) Hóa đơn L1: file đính kèm.
    const invoiceL1: TermKeyDoc = files(8) ? { state: 'ok', hint: `${files(8)} file` } : { state: 'pending', hint: 'Chưa đính kèm hóa đơn L1' }

    // (2)(7)(12) Bảng giá: sáng khi có bảng chính thức.
    const stepText = [
        d.termFlowType === 'DIRECT_ORDER' ? null : `Tạm tính ${haiLinh ? '' : '1 '}${estimate ? '✓' : '–'}`,
        haiLinh ? null : `Tạm tính 2 ${bill ? '✓' : '–'}`,
        `Chính thức ${final ? '✓' : '–'}`,
    ]
        .filter(Boolean)
        .join(' · ')
    const pricing: TermKeyDoc = { state: final ? 'ok' : 'pending', hint: stepText }

    // (13)(14) Hóa đơn điều chỉnh: chỉ cần khi giá chính thức lệch giá đã xuất hóa đơn L1
    // (Hải Linh: so với đơn đặt hàng; chọn phương án giữ giá chiết khấu thì không điều chỉnh).
    const basisTotal = estimate ?? bill ? num((estimate ?? bill).totalAmountVnd) : haiLinh ? orderDocTotal : null
    const keepDiscount = !!(final?.inputSnapshot as any)?.keepDiscount
    const adjNeeded = final && basisTotal !== null ? !keepDiscount && Math.abs(num(final.totalAmountVnd) - basisTotal) >= 1 : null
    const adjFiles = files(13) + files(14)
    const invoiceAdj: TermKeyDoc =
        adjNeeded === false
            ? { state: 'na', hint: 'Không cần: giá chính thức khớp giá đã xuất hóa đơn' }
            : adjNeeded === null
              ? { state: 'pending', hint: 'Chưa biết: chờ bảng giá chính thức' }
              : files(14)
                ? { state: 'ok', hint: `Đã có hóa đơn điều chỉnh · ${adjFiles} file` }
                : { state: 'pending', hint: `Cần điều chỉnh ${ty(num(final.totalAmountVnd) - (basisTotal ?? 0))}` }

    // (15) BB quyết toán: ký 2 bên, chỉ sáng khi đã chốt và có bản đủ dấu.
    const m15 = mark(15)
    const settlementDoc: TermKeyDoc =
        settlement?.status === 'CONFIRMED' && m15?.bothSigned && files(15)
            ? { state: 'ok', hint: `Đã chốt ${settlement.documentNo ?? ''} · đủ dấu 2 bên` }
            : settlement?.status === 'CONFIRMED'
              ? { state: 'pending', hint: `Đã chốt ${settlement.documentNo ?? ''} · chờ bản đủ dấu 2 bên` }
              : settlement
                ? { state: 'pending', hint: 'Nháp, chưa chốt' }
                : { state: 'pending', hint: final ? 'Chưa lập' : 'Sau bảng giá chính thức' }

    return {
        keyDocs: { payL1, delivery, invoiceL1, pricing, invoiceAdj, settlement: settlementDoc },
        // Hải Linh chưa chốt giá chính thức: phải trả theo đơn đặt hàng (chiết khấu tạm tính).
        payable: latest ? num(latest.totalAmountVnd) : haiLinh ? orderDocTotal : null,
        netPaid,
    }
}
