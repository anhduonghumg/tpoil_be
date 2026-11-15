import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { PricingRunStatus, PricingStageType, Prisma, PurchaseBizType, TermPricingMethod } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { HaiLinhFinalDto, UpdateTermPricingSetupDto, UpsertTermSupplierInvoiceDto } from './dto/term-hai-linh.dto'
import { PurchaseTermPricingService } from './purchase-term-pricing.service'
import {
    calculateHaiLinhInvoice,
    HAI_LINH_DEFAULTS,
    HaiLinhCargo,
    HaiLinhParams,
    HaiLinhProduct,
    HaiLinhResult,
    sumHaiLinhInvoices,
} from './pricing/hai-linh-pricing'

const num = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? null : Number(v))
const dec = (v: number | null | undefined) => (v === null || v === undefined ? null : new Prisma.Decimal(v))
const date = (v: string | null | undefined) => (v === undefined ? undefined : v ? new Date(v) : null)

/** Đoán loại hàng theo mặt hàng của đơn: có "E10" là xăng E10, còn lại tính như dầu. */
function guessProduct(lines: Array<{ product?: { code?: string | null; name?: string | null } | null }>): HaiLinhProduct {
    const text = lines.map((l) => `${l.product?.code ?? ''} ${l.product?.name ?? ''}`).join(' ')
    return /E10/i.test(text) ? 'E10' : 'DO'
}

/**
 * Bảng tính đủ dòng như mẫu của NCC kể cả khi còn thiếu số liệu: ô thiếu đưa vào là NaN nên mọi ô
 * tính từ nó cũng NaN, trả ra null (để trống) thay vì bỏ cả bảng.
 */
function draftRows(params: HaiLinhParams, cargo: Record<'mopsUsdPerBbl' | 'fxRate' | 'billBbl' | 'tankActualLiter' | 'tankV15Liter', number | null>, input: {
    qtyActual: number
    receivedV15: number | null
    bnQtyActual: number
    stabilizationVndPerLiter: number
    ethanolVndPerV15: number | null
    provisionalAmountBeforeVat: number | null
}) {
    const v = (x: number | null | undefined) => (x === null || x === undefined || !(x > 0) ? NaN : x)
    const r = calculateHaiLinhInvoice(
        params,
        {
            mopsUsdPerBbl: v(cargo.mopsUsdPerBbl),
            fxRate: v(cargo.fxRate),
            billBbl: v(cargo.billBbl),
            tankActualLiter: v(cargo.tankActualLiter),
            tankV15Liter: v(cargo.tankV15Liter),
        },
        {
            qtyActual: input.qtyActual,
            receivedV15: v(input.receivedV15),
            bnQtyActual: input.bnQtyActual,
            stabilizationVndPerLiter: input.stabilizationVndPerLiter,
            ethanolVndPerV15: params.ethanolRatio > 0 ? v(input.ethanolVndPerV15) : undefined,
            provisionalAmountBeforeVat: input.provisionalAmountBeforeVat ?? undefined,
        },
    )
    const fin = (x: number | null) => (x === null || !Number.isFinite(x) ? null : x)
    return {
        rows: r.rows.map((row) => ({ ...row, value: fin(row.value) })),
        amountBeforeVat: fin(r.amountBeforeVat),
        vatAmount: fin(r.vatAmount),
        totalAmount: fin(r.totalAmount),
        unitVndPerLiter: fin(r.unitVndPerLiter),
        diffBeforeVat: fin(r.diffBeforeVat),
    }
}

/** Cột "Công thức" của bảng chính thức Hải Linh (như bảng giá chuẩn). */
const HAI_LINH_FORMULAS: Record<string, string> = {
    mops: 'TB 11 ngày Platts quanh ngày bill',
    price: 'MOPS + Premium',
    specialTax: 'Giá bán × % TTĐB',
    unitUsd: 'Giá bán + TTĐB',
    cargoUsd: 'Đơn giá bán × Số thùng bill',
    cargoVnd: 'Tổng USD × Tỷ giá',
    unitPerActual: 'Tiền cả tàu ÷ Lít TT lên bồn',
    unitPerV15: 'Tiền cả tàu ÷ Lít 15 lên bồn',
    purchaseActual: 'Lít mua × (1 + hao hụt)',
    purchaseV15: 'Lít mua × (L15 ÷ TT lên bồn) × (1 + hao hụt)',
    baseV15: 'Lít 15 mua × tỷ lệ xăng nền',
    ethanolV15: 'Lít 15 mua × tỷ lệ cồn',
    storageLoss: 'Lít 15 mua × hao hụt',
    goods: 'Đơn giá × lượng mua',
    stabilization: 'Quỹ bình ổn × lít',
    envTax: 'Thuế BVMT × lít',
    storageFee: 'Thuê kho × lít',
    margin: 'Lợi nhuận biên × lít',
    freight: 'Lít 15 mua × (1 + hao hụt tàu) × cước',
    bnFreight: 'Lít về Bắc Ninh × cước',
    blendFee: 'Phí pha chế × lít',
    cost: 'Tiền hàng + thuế, phí',
    unitPerV15Final: 'Giá vốn ÷ (Lít 15 mua − hao hụt)',
    amount: 'Đơn giá L15 × Lít 15 thực nhận',
    vat: 'Tiền × thuế suất GTGT',
    total: 'Tiền + Thuế GTGT',
    unitPerLiter: 'Tiền ÷ Lít thực tế',
}

/** Kho Bắc Ninh thì tính cước Hải Phòng → Bắc Ninh. */
const isBacNinh = (w?: { name?: string | null; code?: string | null } | null) => !!w && /b[aắ]c\s*ninh|\bBN\b/i.test(`${w.name ?? ''} ${w.code ?? ''}`)

const INVOICE_INCLUDE = {
    warehouse: { select: { id: true, name: true, code: true } },
    goodsReceipt: { select: { id: true, receiptNo: true, receiptDate: true, status: true } },
} satisfies Prisma.PurchaseTermSupplierInvoiceInclude

/**
 * Hồ sơ TERM kiểu giá Hải Linh: thông số phụ lục, giá tạm tính (bán lẻ − chiết khấu), số liệu tàu,
 * hóa đơn NCC theo từng đợt và bảng giá chính thức của từng hóa đơn.
 * Kết quả chính thức được tính lại và lưu vào hóa đơn mỗi khi số liệu đổi.
 */
@Injectable()
export class PurchaseTermHaiLinhService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly pricing: PurchaseTermPricingService,
    ) {}

    /** Bảng giá kiểu Hải Linh được ghi thành các stage chuẩn (đánh dấu nguồn) để ô phải trả, quyết toán, giá vốn... đọc chung. */
    private static readonly SOURCE = 'HAI_LINH'

    private async haiLinhStage(tx: Prisma.TransactionClient, orderId: string, stageType: PricingStageType) {
        return tx.purchasePricingStage.findFirst({
            where: { stageType, run: { purchaseOrderId: orderId }, inputSnapshot: { path: ['source'], equals: PurchaseTermHaiLinhService.SOURCE } },
            include: { lines: true },
            orderBy: { id: 'desc' },
        })
    }

    private async haiLinhRun(tx: Prisma.TransactionClient, order: { id: string; supplierCustomerId: string }) {
        const found = await tx.purchasePricingStage.findFirst({
            where: { run: { purchaseOrderId: order.id }, inputSnapshot: { path: ['source'], equals: PurchaseTermHaiLinhService.SOURCE } },
            select: { runId: true },
            orderBy: { id: 'desc' },
        })
        if (found) return found.runId
        // Số lần tính giá không trùng trong hồ sơ.
        const last = await tx.purchasePricingRun.findFirst({ where: { purchaseOrderId: order.id }, orderBy: { version: 'desc' }, select: { version: true } })
        const run = await tx.purchasePricingRun.create({
            data: { purchaseOrderId: order.id, supplierCustomerId: order.supplierCustomerId, status: PricingRunStatus.ESTIMATED, version: (last?.version ?? 0) + 1 },
        })
        return run.id
    }

    /** Ghi / cập nhật một stage của bảng Hải Linh; dòng hàng theo dòng đơn (giữ id dòng để bút toán giá vốn không mất liên kết). */
    private async upsertStage(
        tx: Prisma.TransactionClient,
        order: { id: string; supplierCustomerId: string; lines: Array<{ id: string; productId: string; receivingWarehouseId: string | null; orderedQty: Prisma.Decimal }> },
        stageType: PricingStageType,
        v: { qty: number; amountBeforeVat: number; vatAmount: number; snapshot: Record<string, unknown>; retail?: number | null; discount?: number | null },
    ) {
        const unit = v.qty ? v.amountBeforeVat / v.qty : 0
        const existing = await this.haiLinhStage(tx, order.id, stageType)
        const data = {
            inputSnapshot: { source: PurchaseTermHaiLinhService.SOURCE, ...v.snapshot } as Prisma.InputJsonValue,
            amountVndBeforeTax: new Prisma.Decimal(Math.round(v.amountBeforeVat)),
            vatAmountVnd: new Prisma.Decimal(Math.round(v.vatAmount)),
            totalAmountVnd: new Prisma.Decimal(Math.round(v.amountBeforeVat) + Math.round(v.vatAmount)),
            unitVndPerLiter: new Prisma.Decimal(unit),
            retailPriceVndPerLiter: v.retail !== undefined ? dec(v.retail) : undefined,
            discountVndPerLiter: v.discount !== undefined ? dec(v.discount) : undefined,
        }
        const stage = existing
            ? await tx.purchasePricingStage.update({ where: { id: existing.id }, data })
            : await tx.purchasePricingStage.create({ data: { ...data, stageType, runId: await this.haiLinhRun(tx, order) } })
        // Hồ sơ Hải Linh một mặt hàng: cùng đơn giá cho mọi dòng đơn, lượng chia theo lượng đặt.
        const orderedTotal = order.lines.reduce((t, l) => t + Number(l.orderedQty), 0) || 1
        for (const line of order.lines) {
            const qty = (v.qty * Number(line.orderedQty)) / orderedTotal
            const lineData = {
                productId: line.productId,
                supplierLocationId: line.receivingWarehouseId,
                qtyActual: new Prisma.Decimal(qty),
                unitVndPerLiter: new Prisma.Decimal(unit),
                amountVnd: new Prisma.Decimal(Math.round(qty * unit)),
            }
            const current = existing?.lines.find((l) => l.purchaseOrderLineId === line.id)
            if (current) await tx.purchasePricingStageLine.update({ where: { id: current.id }, data: lineData })
            else await tx.purchasePricingStageLine.create({ data: { ...lineData, stageId: stage.id, purchaseOrderLineId: line.id } })
        }
        return stage
    }

    private async loadOrder(orderId: string, db: Prisma.TransactionClient = this.prisma) {
        const order = await db.purchaseOrder.findFirst({
            where: { id: orderId, bizType: PurchaseBizType.TERM },
            include: {
                termProfile: true,
                lines: { include: { product: { select: { code: true, name: true } } } },
                termSupplierInvoices: { include: INVOICE_INCLUDE, orderBy: [{ invoiceDate: 'asc' }, { createdAt: 'asc' }] },
            },
        })
        if (!order) throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
        if (!order.termProfile) throw new BadRequestException('TERM_PROFILE_NOT_FOUND')
        return order
    }

    private resolveParams(order: Awaited<ReturnType<PurchaseTermHaiLinhService['loadOrder']>>): HaiLinhParams {
        const stored = (order.termProfile!.pricingParams ?? {}) as Partial<HaiLinhParams>
        const product: HaiLinhProduct = stored.product ?? guessProduct(order.lines)
        return {
            ...HAI_LINH_DEFAULTS[product],
            premiumUsdPerBbl: num(order.termProfile!.premiumUsdPerBbl) ?? 0,
            ...stored,
            product,
        }
    }

    private cargoOf(profile: NonNullable<Awaited<ReturnType<PurchaseTermHaiLinhService['loadOrder']>>['termProfile']>) {
        return {
            vesselName: profile.cargoVesselName,
            billDate: profile.cargoBillDate,
            mopsUsdPerBbl: num(profile.cargoMopsUsdPerBbl),
            fxRate: num(profile.cargoFxRate),
            fxDate: profile.cargoFxDate,
            billBbl: num(profile.cargoBillBbl),
            billV15Liter: num(profile.cargoBillV15Liter),
            billActualLiter: num(profile.cargoBillActualLiter),
            tankActualLiter: num(profile.cargoTankActualLiter),
            tankV15Liter: num(profile.cargoTankV15Liter),
        }
    }

    /** Tạm tính / lít đã gồm thuế và trước VAT (đơn giá trên hóa đơn L1 làm tròn 2 số lẻ như NCC). */
    private provisionalUnit(profile: { retailPriceVndPerLiter: Prisma.Decimal | null; provisionalDiscountVndPerLiter: Prisma.Decimal | null }, vatRate: number) {
        const retail = num(profile.retailPriceVndPerLiter)
        if (retail === null) return null
        const withTax = retail - (num(profile.provisionalDiscountVndPerLiter) ?? 0)
        return { withTax, beforeVat: Math.round((withTax / (1 + vatRate)) * 100) / 100 }
    }

    /** Tính bảng chính thức cho mọi hóa đơn; trả kèm những ô còn thiếu để màn hình nhắc. */
    private compute(order: Awaited<ReturnType<PurchaseTermHaiLinhService['loadOrder']>>, receiptCargo?: { billBbl: number | null; tankActualLiter: number | null; tankV15Liter: number | null }) {
        const params = this.resolveParams(order)
        const savedCargo = this.cargoOf(order.termProfile!)
        const cargo = {
            ...savedCargo,
            billBbl: savedCargo.billBbl ?? receiptCargo?.billBbl ?? null,
            tankActualLiter: savedCargo.tankActualLiter ?? receiptCargo?.tankActualLiter ?? null,
            tankV15Liter: savedCargo.tankV15Liter ?? receiptCargo?.tankV15Liter ?? null,
        }
        const cargoMissing = [
            cargo.mopsUsdPerBbl === null && 'MOPS',
            cargo.fxRate === null && 'tỷ giá',
            cargo.billBbl === null && 'số thùng theo bill',
            !cargo.tankActualLiter && 'lít thực tế lên bồn',
            !cargo.tankV15Liter && 'lít 15 lên bồn',
        ].filter(Boolean) as string[]
        const cargoInput: HaiLinhCargo | null = cargoMissing.length
            ? null
            : {
                  mopsUsdPerBbl: cargo.mopsUsdPerBbl!,
                  fxRate: cargo.fxRate!,
                  billBbl: cargo.billBbl!,
                  tankActualLiter: cargo.tankActualLiter!,
                  tankV15Liter: cargo.tankV15Liter!,
              }

        const invoices = order.termSupplierInvoices.map((inv) => {
            const missing = [
                ...cargoMissing.map((m) => `tàu: ${m}`),
                inv.receivedV15 === null && 'lít 15 thực nhận',
                params.ethanolRatio > 0 && inv.ethanolVndPerV15 === null && 'giá cồn',
            ].filter(Boolean) as string[]
            const result: HaiLinhResult | null =
                missing.length || !cargoInput
                    ? null
                    : calculateHaiLinhInvoice(params, cargoInput, {
                          qtyActual: Number(inv.qtyActual),
                          stabilizationVndPerLiter: Number(inv.stabilizationVndPerLiter),
                          bnQtyActual: Number(inv.bnQtyActual),
                          receivedV15: Number(inv.receivedV15),
                          ethanolVndPerV15: num(inv.ethanolVndPerV15) ?? undefined,
                          provisionalAmountBeforeVat: num(inv.provisionalAmountBeforeVat) ?? undefined,
                      })
            return { inv, missing, result }
        })
        return { params, cargo, cargoMissing, invoices }
    }

    /** Lưu kết quả chính thức vào từng hóa đơn (để danh sách, quyết toán, báo cáo đọc thẳng). */
    private async persist(orderId: string, tx?: Prisma.TransactionClient): Promise<void> {
        if (!tx) return this.prisma.$transaction((db) => this.persist(orderId, db))
        const order = await this.loadOrder(orderId, tx)
        const defaults = await this.lotDefaults(order, tx)
        const { invoices } = this.compute(order, defaults.receipt)
        await Promise.all(
            invoices.map(({ inv, result }) =>
                tx.purchaseTermSupplierInvoice.update({
                    where: { id: inv.id },
                    data: result
                        ? {
                              officialAmountBeforeVat: dec(result.amountBeforeVat),
                              officialVatAmount: dec(result.vatAmount),
                              officialUnitVndPerLiter: dec(result.unitVndPerLiter),
                              diffBeforeVat: dec(result.diffBeforeVat),
                              officialRows: result.rows as unknown as Prisma.InputJsonValue,
                              calculatedAt: new Date(),
                          }
                        : {
                              officialAmountBeforeVat: null,
                              officialVatAmount: null,
                              officialUnitVndPerLiter: null,
                              diffBeforeVat: null,
                              officialRows: Prisma.DbNull,
                              calculatedAt: null,
                          },
                }),
            ),
        )
    }

    /** Tính lại phần lấy từ phiếu; số lít mua trên hóa đơn và số liệu cả tàu nhập riêng được giữ nguyên. */
    async refreshReceiptDependencies(tx: Prisma.TransactionClient, orderId: string, receiptId: string, previous: { tankQty: number; receivedV15: number | null }) {
        const order = await this.loadOrder(orderId, tx)
        if (order.termProfile!.pricingMethod !== TermPricingMethod.HAI_LINH) return
        const receipt = await tx.goodsReceipt.findFirst({
            where: { id: receiptId, purchaseOrderId: orderId, status: 'CONFIRMED' },
            include: { warehouse: { select: { name: true, code: true } }, lines: true },
        })
        const line = receipt?.lines[0]
        if (receipt && line) {
            for (const inv of order.termSupplierInvoices.filter((inv) => inv.goodsReceiptId === receiptId)) {
                await tx.purchaseTermSupplierInvoice.update({
                    where: { id: inv.id },
                    data: {
                        receivedV15: num(inv.receivedV15) === previous.receivedV15 ? line.tankQtyV15 ?? line.v15Qty : undefined,
                        bnQtyActual: isBacNinh(receipt.warehouse) && Number(inv.bnQtyActual) === previous.tankQty
                            ? line.tankQty ?? line.actualQty : undefined,
                    },
                })
            }
        }
        await this.persist(orderId, tx)
        const finalized = await this.haiLinhStage(tx, orderId, PricingStageType.FINAL)
        if (finalized) {
            const snapshot = (finalized.inputSnapshot ?? {}) as Record<string, unknown>
            const r = await this.resolveFinal(order, { priceOption: snapshot.keepDiscount ? 'DISCOUNT' : 'OFFICIAL' }, tx)
            if ((!snapshot.keepDiscount && (r.missing.length || r.draft.amountBeforeVat === null)) ||
                (snapshot.keepDiscount && r.provisionalBeforeVat === null)) {
                throw new BadRequestException({ code: 'TERM_HAI_LINH_RECEIPT_RECALC_INCOMPLETE', message: `Không thể tính lại bảng chính thức sau thay đổi: ${r.missing.join(', ')}. Kiểm tra số liệu trước khi lưu.` })
            }
            const savedRows = await tx.purchasePricingSheetRow.findMany({ where: { stageId: finalized.id }, select: { code: true, calculatedValue: true } })
            const before = new Map(savedRows.map((row) => [row.code, num(row.calculatedValue)]))
            const rowsChanged = savedRows.length !== r.draft.rows.length || r.draft.rows.some((row) => {
                const previous = before.get(row.code)
                return previous == null || row.value == null ? previous !== row.value : Math.abs(previous - row.value) > 1e-6
            })
            if (rowsChanged) await this.writeFinal(tx, order, r)
        }
    }

    /** Lần chốt gần nhất; `stale` = bảng tính hiện tại đã khác số đã chốt (cần chốt lại). */
    private async finalizedInfo(orderId: string, currentAmount: number | null) {
        const stage = await this.haiLinhStage(this.prisma, orderId, PricingStageType.FINAL)
        if (!stage) return null
        const snap = (stage.inputSnapshot ?? {}) as Record<string, unknown>
        const amount = num(stage.amountVndBeforeTax)
        return {
            at: (snap.finalizedAt as string) ?? null,
            version: Number(snap.version ?? 1),
            keepDiscount: !!snap.keepDiscount,
            amountBeforeVat: amount,
            totalAmount: num(stage.totalAmountVnd),
            stale: !snap.keepDiscount && currentAmount !== null && amount !== null && Math.abs(currentAmount - amount) >= 1,
        }
    }

    /* ===================== Bảng chính thức cả lô (mục 12) ===================== */

    /** Số liệu lô của Thiên Phúc mặc định: lần lưu trước, không có thì theo phiếu giao nhận / số đặt. */
    private async lotDefaults(order: Awaited<ReturnType<PurchaseTermHaiLinhService['loadOrder']>>, db: Prisma.TransactionClient = this.prisma) {
        const last = await this.haiLinhStage(db, order.id, PricingStageType.FINAL)
        const snap = ((last?.inputSnapshot ?? {}) as Record<string, any>).lot as Record<string, number | null> | undefined
        const receipts = await db.goodsReceipt.findMany({
            where: { purchaseOrderId: order.id, status: 'CONFIRMED' },
            select: { warehouse: { select: { name: true, code: true } }, lines: { select: { actualQty: true, tankQty: true, v15Qty: true, tankQtyV15: true, billDate: true, factoryBarrelQty: true, temporaryWithdrawQty: true } } },
        })
        const lines = receipts.flatMap((r) => r.lines.map((l) => ({ ...l, bn: isBacNinh(r.warehouse) })))
        // Lít 15 thực nhận = lên bồn kho L15 (số thực nhận) của phiếu; thiếu thì lấy rút tạm tính V15.
        const v15s = lines.map((l) => num(l.tankQtyV15 ?? l.v15Qty))
        const orderedQty = order.lines.reduce((t, l) => t + Number(l.orderedQty), 0)
        const sumAll = (pick: (l: (typeof lines)[number]) => Prisma.Decimal | null) =>
            lines.length && lines.every((l) => pick(l) !== null) ? lines.reduce((t, l) => t + Number(pick(l)), 0) : null
        const withdraw = sumAll((l) => l.temporaryWithdrawQty)
        // Ngày bill: ngày sớm nhất ghi trên phiếu giao nhận đã xác nhận.
        const billDates = lines.map((l) => l.billDate).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())
        return {
            billDate: billDates[0] ?? null,
            // Số thùng / lên bồn của phần mình trên phiếu: cùng tỷ lệ với cả tàu nên ra cùng đơn giá.
            receipt: {
                billBbl: sumAll((l) => l.factoryBarrelQty),
                tankActualLiter: sumAll((l) => l.tankQty ?? l.actualQty),
                tankV15Liter: sumAll((l) => l.tankQtyV15),
            },
            // Lít thực tế mua (hóa đơn L1) = số lượng được rút tạm tính của phiếu.
            qtyActual: snap?.qtyActual ?? (withdraw && withdraw > 0 ? withdraw : orderedQty),
            receivedV15: snap?.receivedV15 ?? (lines.length && v15s.every((x) => x !== null) ? v15s.reduce((t: number, x) => t + (x as number), 0) : null),
            bnQtyActual: snap?.bnQtyActual ?? lines.filter((l) => l.bn).reduce((t, l) => t + Number(l.tankQty ?? l.actualQty), 0),
            stabilizationVndPerLiter: snap?.stabilizationVndPerLiter ?? 0,
            ethanolVndPerV15: snap?.ethanolVndPerV15 ?? null,
        }
    }

    /** Thông số + số liệu tàu + số liệu lô sau khi chồng số đang nhập (dto) lên số đã lưu. */
    private async resolveFinal(order: Awaited<ReturnType<PurchaseTermHaiLinhService['loadOrder']>>, dto: HaiLinhFinalDto, db: Prisma.TransactionClient = this.prisma) {
        const stored = this.resolveParams(order)
        const product = dto.params?.product ?? stored.product
        const base = product !== stored.product ? { ...HAI_LINH_DEFAULTS[product], premiumUsdPerBbl: stored.premiumUsdPerBbl } : stored
        const overrides = Object.fromEntries(Object.entries(dto.params ?? {}).filter(([, v]) => v !== undefined && v !== null))
        const params = { ...base, ...overrides, product } as HaiLinhParams & { priceChoice?: boolean }
        const pick = <T,>(v: T | undefined, saved: T) => (v === undefined ? saved : v)
        const saved = this.cargoOf(order.termProfile!)
        const d = await this.lotDefaults(order, db)
        const cargo = {
            vesselName: pick(dto.cargoVesselName, saved.vesselName),
            billDate: dto.cargoBillDate === undefined ? (saved.billDate ?? d.billDate) : dto.cargoBillDate ? new Date(dto.cargoBillDate) : null,
            fxDate: dto.cargoFxDate === undefined ? saved.fxDate : dto.cargoFxDate ? new Date(dto.cargoFxDate) : null,
            mopsUsdPerBbl: pick(dto.cargoMopsUsdPerBbl, saved.mopsUsdPerBbl),
            fxRate: pick(dto.cargoFxRate, saved.fxRate),
            billBbl: pick(dto.cargoBillBbl, saved.billBbl ?? d.receipt.billBbl),
            tankActualLiter: pick(dto.cargoTankActualLiter, saved.tankActualLiter ?? d.receipt.tankActualLiter),
            tankV15Liter: pick(dto.cargoTankV15Liter, saved.tankV15Liter ?? d.receipt.tankV15Liter),
        }
        // Ô nào đang lấy từ phiếu giao nhận (chưa nhập/lưu số cả tàu) để màn hình ghi chú.
        const fromReceipt = [
            dto.cargoBillDate === undefined && saved.billDate == null && d.billDate && 'billDate',
            dto.cargoBillBbl === undefined && saved.billBbl == null && d.receipt.billBbl != null && 'billBbl',
            dto.cargoTankActualLiter === undefined && saved.tankActualLiter == null && d.receipt.tankActualLiter != null && 'tankActual',
            dto.cargoTankV15Liter === undefined && saved.tankV15Liter == null && d.receipt.tankV15Liter != null && 'tankV15',
        ].filter(Boolean) as string[]
        const lot = {
            qtyActual: pick(dto.qtyActual, d.qtyActual) ?? d.qtyActual,
            receivedV15: pick(dto.receivedV15, d.receivedV15),
            bnQtyActual: pick(dto.bnQtyActual, d.bnQtyActual) ?? 0,
            stabilizationVndPerLiter: pick(dto.stabilizationVndPerLiter, d.stabilizationVndPerLiter) ?? 0,
            ethanolVndPerV15: pick(dto.ethanolVndPerV15, d.ethanolVndPerV15),
        }
        const priceOption = ((dto.priceOption === undefined ? order.termProfile!.priceOption : dto.priceOption) ?? 'OFFICIAL') as 'OFFICIAL' | 'DISCOUNT'
        const unit = this.provisionalUnit(order.termProfile!, params.vatRate)
        const provisionalBeforeVat = unit ? Math.round(unit.beforeVat * lot.qtyActual) : null
        const provisionalVat = provisionalBeforeVat === null ? null : Math.round(provisionalBeforeVat * params.vatRate)
        const missing = [
            cargo.mopsUsdPerBbl == null && 'MOPS',
            cargo.fxRate == null && 'tỷ giá',
            cargo.billBbl == null && 'số thùng theo bill',
            !cargo.tankActualLiter && 'lít thực tế lên bồn',
            !cargo.tankV15Liter && 'lít 15 lên bồn',
            lot.receivedV15 == null && 'lít 15 thực nhận',
            params.ethanolRatio > 0 && lot.ethanolVndPerV15 == null && 'giá cồn',
        ].filter(Boolean) as string[]
        const draft = draftRows(params, cargo, { ...lot, provisionalAmountBeforeVat: provisionalBeforeVat })
        return { params, cargo, lot, priceOption, provisionalBeforeVat, provisionalVat, missing, draft, fromReceipt }
    }

    /** Ghi chú cột "Ghi chú" của các dòng tiền: số tạm tính (đơn đặt hàng) và phần điều chỉnh. */
    private finalNotes(r: Awaited<ReturnType<PurchaseTermHaiLinhService['resolveFinal']>>) {
        if (r.provisionalBeforeVat === null) return {} as Record<string, number | null>
        const vat = r.provisionalVat ?? 0
        return {
            amount: r.provisionalBeforeVat,
            vat,
            total: r.provisionalBeforeVat + vat,
            unitPerLiter: r.lot.qtyActual ? r.provisionalBeforeVat / r.lot.qtyActual : null,
        } as Record<string, number | null>
    }

    async previewFinal(orderId: string, dto: HaiLinhFinalDto) {
        const order = await this.assertHaiLinh(orderId)
        const r = await this.resolveFinal(order, dto)
        const temp = this.finalNotes(r)
        return {
            params: r.params,
            defaults: HAI_LINH_DEFAULTS[r.params.product],
            cargo: r.cargo,
            lot: r.lot,
            priceOption: r.priceOption,
            provisionalBeforeVat: r.provisionalBeforeVat,
            provisionalVat: r.provisionalVat,
            missing: r.missing,
            fromReceipt: r.fromReceipt,
            rows: r.draft.rows.map((row) => ({ ...row, provisional: temp[row.code] ?? null })),
            amountBeforeVat: r.draft.amountBeforeVat,
            vatAmount: r.draft.vatAmount,
            totalAmount: r.draft.totalAmount,
            unitVndPerLiter: r.draft.unitVndPerLiter,
        }
    }

    /**
     * Lưu bảng chính thức (mục 12) theo công thức Hải Linh: lưu thông số/số liệu tàu vào hồ sơ, ghi bảng giá
     * chính thức chuẩn (các dòng bảng như NCC) và ghi giá vốn các lô đã nhập. Lưu lại thì thay bảng cũ.
     */
    async saveFinal(orderId: string, dto: HaiLinhFinalDto) {
        const order = await this.assertHaiLinh(orderId)
        const r = await this.resolveFinal(order, dto)
        const keepDiscount = r.priceOption === 'DISCOUNT'
        if (keepDiscount && r.provisionalBeforeVat === null) {
            throw new BadRequestException({ code: 'TERM_HAI_LINH_RETAIL_PRICE_REQUIRED', message: 'Chưa có giá đặt hàng (giá bán lẻ − chiết khấu) để giữ giá chiết khấu.' })
        }
        if (!keepDiscount && (r.missing.length || r.draft.amountBeforeVat === null)) {
            throw new BadRequestException({ code: 'TERM_HAI_LINH_FINAL_INCOMPLETE', message: `Còn thiếu: ${r.missing.join(', ')}.` })
        }
        // Thông số phụ lục + số liệu tàu lưu vào hồ sơ (lần sau mở lại, bảng sếp, hồ sơ cùng NCC dùng tiếp).
        const { qtyActual: _q, receivedV15: _r, bnQtyActual: _b, stabilizationVndPerLiter: _s, ethanolVndPerV15: _e, ...setup } = dto
        await this.updateSetup(orderId, { ...setup, priceOption: r.priceOption })

        await this.prisma.$transaction((tx) => this.writeFinal(tx, order, r), { timeout: 60_000 })
        return this.previewFinal(orderId, {})
    }

    private async writeFinal(tx: Prisma.TransactionClient, order: Awaited<ReturnType<PurchaseTermHaiLinhService['loadOrder']>>, r: Awaited<ReturnType<PurchaseTermHaiLinhService['resolveFinal']>>) {
        const orderId = order.id
        const keepDiscount = r.priceOption === 'DISCOUNT'
        const qty = r.lot.qtyActual
        const amountBeforeVat = keepDiscount ? r.provisionalBeforeVat! : r.draft.amountBeforeVat!
        const vatAmount = keepDiscount ? (r.provisionalVat ?? 0) : (r.draft.vatAmount ?? 0)
        const temp = this.finalNotes(r)
        const nfmt = (v: number, digits = 0) => v.toLocaleString('vi-VN', { maximumFractionDigits: digits })
        const INPUTS = new Set(['mops', 'premium', 'billBbl', 'fx', 'tankActual', 'tankV15', 'receivedV15'])
        const sheetRows = r.draft.rows.map((row, i) => {
            const t = temp[row.code]
            const note =
                t === undefined || t === null
                    ? null
                    : `Tạm tính ${nfmt(t, row.unit.startsWith('đ/') ? 2 : 0)}${row.value === null ? '' : ` · điều chỉnh ${nfmt(row.value - t, row.unit.startsWith('đ/') ? 2 : 0)}`}`
            return {
                rowNo: i + 1,
                code: row.code,
                label: row.code === 'vat' ? `Thuế GTGT ${r.params.vatRate ? `${nfmt(r.params.vatRate * 100, 2)}%` : '(KKKNT)'}` : row.label,
                rowType: INPUTS.has(row.code) ? 'INPUT' : row.code === 'vat' ? 'TAX' : ['cost', 'amount', 'total'].includes(row.code) ? 'RESULT' : 'FORMULA',
                valueType: row.unit === 'VND' ? 'MONEY' : 'NUMBER',
                calculatedValue: row.value === null ? null : new Prisma.Decimal(row.value.toFixed(6)),
                unit: row.unit,
                formula: HAI_LINH_FORMULAS[row.code] ?? null,
                note,
                isInput: INPUTS.has(row.code),
                isResult: ['amount', 'total'].includes(row.code),
                isBold: !!row.strong,
                isHighlighted: ['cost', 'amount'].includes(row.code),
                sortOrder: i + 1,
            } as const
        })

        const previous = await this.haiLinhStage(tx, orderId, PricingStageType.FINAL)
        const version = Number((previous?.inputSnapshot as Record<string, unknown> | null)?.version ?? 0) + 1
        const stage = await this.upsertStage(tx, order, PricingStageType.FINAL, {
            qty,
            amountBeforeVat,
            vatAmount,
            snapshot: {
                version,
                keepDiscount,
                product: r.params.product,
                finalizedAt: new Date().toISOString(),
                lot: r.lot,
                vesselName: r.cargo.vesselName,
                billDate: r.cargo.billDate,
                vatRate: r.params.vatRate,
                provisionalBeforeVat: r.provisionalBeforeVat,
                provisionalVat: r.provisionalVat,
            },
        })
        // Các ô chung của bảng giá (khung so sánh, thẻ trên hộp xem) giống bảng chính thức nhà khác.
        const d = (v: number | null | undefined) => (v === null || v === undefined ? null : new Prisma.Decimal(v))
        await tx.purchasePricingStage.update({
            where: { id: stage.id },
            data: {
                mopsAvgUsdPerBbl: d(r.cargo.mopsUsdPerBbl),
                premiumUsdPerBbl: d(r.params.premiumUsdPerBbl),
                fxRate: d(r.cargo.fxRate),
                fxRateDate: r.cargo.fxDate ?? r.cargo.billDate ?? null,
                fxStage: 'OFFICIAL',
                billBarrelQty: d(r.cargo.billBbl),
                tankQtyLiter: d(qty),
                vatRate: d(r.params.vatRate * 100),
                contractPaymentAmountVnd: d(Math.round(amountBeforeVat) + Math.round(vatAmount)),
                envTaxVndPerLiter: d(r.params.envTaxVndPerLiter),
                fundAdjustmentVndPerLiter: d(r.lot.stabilizationVndPerLiter),
            },
        })
        await tx.purchasePricingSheetRow.deleteMany({ where: { stageId: stage.id } })
        await tx.purchasePricingSheetRow.createMany({ data: sheetRows.map((row) => ({ ...row, stageId: stage.id })) })
        await this.pricing.postFinalCostLayers(tx, orderId, `${stage.runId}:hl${version}`, stage.id)
        await tx.purchasePricingRun.update({
            where: { id: stage.runId },
            data: { status: PricingRunStatus.POSTED, postedAt: new Date(), qtyActualTotal: new Prisma.Decimal(qty) },
        })
    }

    async getSheet(orderId: string) {
        const order = await this.loadOrder(orderId)
        const profile = order.termProfile!
        const receiptDefaults = await this.lotDefaults(order)
        const { params, cargo, cargoMissing, invoices } = this.compute(order, receiptDefaults.receipt)
        const orderedQty = order.lines.reduce((t, l) => t + Number(l.orderedQty), 0)
        const provisional = this.provisionalUnit(profile, params.vatRate)
        const priced = invoices.filter((x) => x.result)
        const sum = priced.length
            ? sumHaiLinhInvoices(
                  priced.map((x) => x.result!),
                  priced.map((x) => Number(x.inv.qtyActual)),
              )
            : null
        const invoicedQty = invoices.reduce((t, x) => t + Number(x.inv.qtyActual), 0)
        const provisionalBeforeVat = invoices.reduce((t, x) => t + (num(x.inv.provisionalAmountBeforeVat) ?? 0), 0)
        // Các hồ sơ khác cùng đề nghị mua hàng (mỗi sản phẩm một hồ sơ).
        const groupOrders = profile.orderGroupId
            ? await this.prisma.purchaseOrder.findMany({
                  where: { id: { not: orderId }, termProfile: { orderGroupId: profile.orderGroupId } },
                  select: { id: true, orderNo: true, status: true, lines: { select: { orderedQty: true, product: { select: { code: true, name: true } } } } },
                  orderBy: { orderNo: 'asc' },
              })
            : []

        // Chưa có hóa đơn NCC: bảng tính tạm cả lô theo số lượng đặt, lít 15 thực nhận lấy từ phiếu giao nhận.
        let lot: null | (ReturnType<typeof draftRows> & {
            qtyActual: number
            receivedV15: number | null
            bnQtyActual: number
            provisionalAmountBeforeVat: number | null
            provisionalVatAmount: number | null
            missing: string[]
        }) = null
        if (!invoices.length) {
            const receipts = await this.prisma.goodsReceipt.findMany({
                where: { purchaseOrderId: orderId, status: 'CONFIRMED' },
                select: { warehouse: { select: { name: true, code: true } }, lines: { select: { actualQty: true, tankQty: true, v15Qty: true, tankQtyV15: true } } },
            })
            const lines = receipts.flatMap((r) => r.lines.map((l) => ({ ...l, bn: isBacNinh(r.warehouse) })))
            const v15s = lines.map((l) => num(l.tankQtyV15 ?? l.v15Qty))
            const receivedV15 = lines.length && v15s.every((x) => x !== null) ? v15s.reduce((t: number, x) => t + (x as number), 0) : null
            const bnQty = lines.filter((l) => l.bn).reduce((t, l) => t + Number(l.tankQty ?? l.actualQty), 0)
            const provisionalLot = provisional ? Math.round(provisional.beforeVat * orderedQty) : null
            const draft = draftRows(params, cargo, {
                qtyActual: orderedQty,
                receivedV15,
                bnQtyActual: bnQty,
                stabilizationVndPerLiter: 0,
                ethanolVndPerV15: null,
                provisionalAmountBeforeVat: provisionalLot,
            })
            lot = {
                ...draft,
                qtyActual: orderedQty,
                receivedV15,
                bnQtyActual: bnQty,
                provisionalAmountBeforeVat: provisionalLot,
                provisionalVatAmount: provisionalLot === null ? null : Math.round(provisionalLot * params.vatRate),
                missing: [...cargoMissing.map((m) => `tàu: ${m}`), receivedV15 === null && 'lít 15 thực nhận (phiếu giao nhận)'].filter(Boolean) as string[],
            }
        }

        return {
            lot,
            groupOrders: groupOrders.map((o) => ({
                id: o.id,
                orderNo: o.orderNo,
                status: o.status,
                productName: o.lines.map((l) => l.product?.name ?? l.product?.code).filter(Boolean).join(', '),
                qty: o.lines.reduce((t, l) => t + Number(l.orderedQty), 0),
            })),
            pricingMethod: profile.pricingMethod,
            product: params.product,
            params,
            defaults: { ...HAI_LINH_DEFAULTS[params.product], premiumUsdPerBbl: num(profile.premiumUsdPerBbl) ?? 0 },
            retailPriceVndPerLiter: num(profile.retailPriceVndPerLiter),
            provisionalDiscountVndPerLiter: num(profile.provisionalDiscountVndPerLiter),
            provisionalUnitVndPerLiter: provisional?.withTax ?? null,
            provisionalUnitBeforeVat: provisional?.beforeVat ?? null,
            priceOption: profile.priceOption,
            appendixNo: profile.appendixNo,
            cargo,
            cargoMissing,
            invoices: invoices.map(({ inv, missing, result }) => ({
                // Đủ dòng bảng tính (ô thiếu để trống) để màn hình luôn hiện như bảng của NCC.
                rows:
                    result?.rows ??
                    draftRows(params, cargo, {
                        qtyActual: Number(inv.qtyActual),
                        receivedV15: num(inv.receivedV15),
                        bnQtyActual: Number(inv.bnQtyActual),
                        stabilizationVndPerLiter: Number(inv.stabilizationVndPerLiter),
                        ethanolVndPerV15: num(inv.ethanolVndPerV15),
                        provisionalAmountBeforeVat: num(inv.provisionalAmountBeforeVat),
                    }).rows,
                id: inv.id,
                goodsReceiptId: inv.goodsReceiptId,
                goodsReceipt: inv.goodsReceipt,
                invoiceSymbol: inv.invoiceSymbol,
                invoiceNo: inv.invoiceNo,
                invoiceDate: inv.invoiceDate,
                warehouse: inv.warehouse,
                qtyActual: Number(inv.qtyActual),
                receivedV15: num(inv.receivedV15),
                bnQtyActual: Number(inv.bnQtyActual),
                stabilizationVndPerLiter: Number(inv.stabilizationVndPerLiter),
                ethanolVndPerV15: num(inv.ethanolVndPerV15),
                provisionalAmountBeforeVat: num(inv.provisionalAmountBeforeVat),
                provisionalVatAmount: num(inv.provisionalVatAmount),
                adjustmentInvoiceNo: inv.adjustmentInvoiceNo,
                adjustmentInvoiceDate: inv.adjustmentInvoiceDate,
                note: inv.note,
                missing,
                result,
            })),
            finalized: await this.finalizedInfo(orderId, sum?.amountBeforeVat ?? null),
            summary: {
                orderedQty,
                invoicedQty,
                pricedCount: priced.length,
                invoiceCount: invoices.length,
                provisionalBeforeVat,
                amountBeforeVat: sum?.amountBeforeVat ?? null,
                vatAmount: sum?.vatAmount ?? null,
                totalAmount: sum?.totalAmount ?? null,
                unitVndPerLiter: sum?.unitVndPerLiter ?? null,
                // Chỉ có chênh lệch tổng khi mọi hóa đơn đã tính được.
                diffBeforeVat: priced.length === invoices.length && sum ? sum.diffBeforeVat : null,
            },
        }
    }

    async updateSetup(orderId: string, dto: UpdateTermPricingSetupDto) {
        const order = await this.loadOrder(orderId)
        if (dto.orderGroupId && dto.orderGroupId !== orderId) {
            const leader = await this.prisma.purchaseOrder.findFirst({
                where: { id: dto.orderGroupId, supplierCustomerId: order.supplierCustomerId, termProfile: { pricingMethod: TermPricingMethod.HAI_LINH } },
                select: { id: true },
            })
            if (!leader) throw new BadRequestException('Hồ sơ đầu nhóm đề nghị mua hàng không hợp lệ (phải cùng NCC Hải Linh).')
        }
        const stored = (order.termProfile!.pricingParams ?? {}) as Record<string, unknown>
        // Đổi loại hàng thì bỏ các thông số đã sửa của loại cũ (tránh mang hao hụt DO sang E10).
        const productChanged = dto.params?.product && dto.params.product !== stored.product
        const nextParams = dto.params
            ? Object.fromEntries(
                  Object.entries({ ...(productChanged ? {} : stored), ...dto.params }).filter(([k, v]) => v !== undefined && v !== null && k !== 'premiumUsdPerBbl'),
              )
            : undefined
        await this.prisma.termPurchaseProfile.update({
            where: { purchaseOrderId: orderId },
            data: {
                pricingParams: nextParams as Prisma.InputJsonValue | undefined,
                // Premium giữ ở cột riêng của hồ sơ (dùng chung với kiểu chuẩn).
                premiumUsdPerBbl: dto.params?.premiumUsdPerBbl !== undefined ? dec(dto.params.premiumUsdPerBbl) : undefined,
                retailPriceVndPerLiter: dto.retailPriceVndPerLiter !== undefined ? dec(dto.retailPriceVndPerLiter) : undefined,
                provisionalDiscountVndPerLiter: dto.provisionalDiscountVndPerLiter !== undefined ? dec(dto.provisionalDiscountVndPerLiter) : undefined,
                priceOption: dto.priceOption !== undefined ? dto.priceOption : undefined,
                appendixNo: dto.appendixNo !== undefined ? dto.appendixNo?.trim() || null : undefined,
                orderGroupId: dto.orderGroupId !== undefined ? dto.orderGroupId : undefined,
                cargoVesselName: dto.cargoVesselName !== undefined ? dto.cargoVesselName?.trim() || null : undefined,
                cargoBillDate: date(dto.cargoBillDate),
                cargoMopsUsdPerBbl: dto.cargoMopsUsdPerBbl !== undefined ? dec(dto.cargoMopsUsdPerBbl) : undefined,
                cargoFxRate: dto.cargoFxRate !== undefined ? dec(dto.cargoFxRate) : undefined,
                cargoFxDate: date(dto.cargoFxDate),
                cargoBillBbl: dto.cargoBillBbl !== undefined ? dec(dto.cargoBillBbl) : undefined,
                cargoBillV15Liter: dto.cargoBillV15Liter !== undefined ? dec(dto.cargoBillV15Liter) : undefined,
                cargoBillActualLiter: dto.cargoBillActualLiter !== undefined ? dec(dto.cargoBillActualLiter) : undefined,
                cargoTankActualLiter: dto.cargoTankActualLiter !== undefined ? dec(dto.cargoTankActualLiter) : undefined,
                cargoTankV15Liter: dto.cargoTankV15Liter !== undefined ? dec(dto.cargoTankV15Liter) : undefined,
            },
        })
        await this.persist(orderId)
        return this.getSheet(orderId)
    }

    /** Lấy sẵn lượng / kho từ phiếu giao nhận và tạm tính theo đơn giá hóa đơn L1 cho các ô còn trống. */
    private async invoiceData(orderId: string, dto: UpsertTermSupplierInvoiceDto, current?: { qtyActual: Prisma.Decimal; provisionalAmountBeforeVat: Prisma.Decimal | null }) {
        let fromReceipt: { qty?: number; v15?: number | null; warehouseId?: string; bn?: boolean } = {}
        if (dto.goodsReceiptId) {
            const receipt = await this.prisma.goodsReceipt.findFirst({
                where: { id: dto.goodsReceiptId, purchaseOrderId: orderId },
                include: { warehouse: { select: { name: true, code: true } }, lines: true },
            })
            if (!receipt) throw new BadRequestException({ code: 'TERM_RECEIPT_NOT_IN_ORDER', message: 'Phiếu giao nhận không thuộc hồ sơ này.' })
            const line = receipt.lines[0]
            fromReceipt = {
                qty: line ? Number(line.tankQty ?? line.actualQty) : undefined,
                v15: line ? num(line.tankQtyV15 ?? line.v15Qty) : null,
                warehouseId: receipt.warehouseId,
                bn: isBacNinh(receipt.warehouse),
            }
        }
        const qty = dto.qtyActual ?? fromReceipt.qty ?? (current ? Number(current.qtyActual) : undefined)
        if (qty === undefined || qty <= 0) throw new BadRequestException({ code: 'TERM_INVOICE_QTY_REQUIRED', message: 'Nhập số lít trên hóa đơn.' })

        let bnQty = dto.bnQtyActual
        if (bnQty === undefined && dto.warehouseId !== undefined) {
            const w = dto.warehouseId ? await this.prisma.warehouse.findUnique({ where: { id: dto.warehouseId }, select: { name: true, code: true } }) : null
            bnQty = isBacNinh(w) ? qty : 0
        }
        if (bnQty === undefined && fromReceipt.bn !== undefined && !current) bnQty = fromReceipt.bn ? qty : 0

        let provisional = dto.provisionalAmountBeforeVat
        let provisionalVat = dto.provisionalVatAmount
        if (provisional === undefined && !current?.provisionalAmountBeforeVat) {
            const order = await this.loadOrder(orderId)
            const params = this.resolveParams(order)
            const unit = this.provisionalUnit(order.termProfile!, params.vatRate)
            if (unit) {
                provisional = Math.round(unit.beforeVat * qty)
                provisionalVat = provisionalVat ?? Math.round(provisional * params.vatRate)
            }
        }

        return {
            goodsReceiptId: dto.goodsReceiptId !== undefined ? dto.goodsReceiptId : undefined,
            invoiceSymbol: dto.invoiceSymbol !== undefined ? dto.invoiceSymbol?.trim() || null : undefined,
            invoiceNo: dto.invoiceNo !== undefined ? dto.invoiceNo?.trim() || null : undefined,
            invoiceDate: date(dto.invoiceDate),
            warehouseId: dto.warehouseId !== undefined ? dto.warehouseId : fromReceipt.warehouseId,
            qtyActual: new Prisma.Decimal(qty),
            receivedV15: dto.receivedV15 !== undefined ? dec(dto.receivedV15) : fromReceipt.v15 !== undefined ? dec(fromReceipt.v15) : undefined,
            bnQtyActual: bnQty !== undefined ? new Prisma.Decimal(bnQty) : undefined,
            stabilizationVndPerLiter: dto.stabilizationVndPerLiter !== undefined ? new Prisma.Decimal(dto.stabilizationVndPerLiter) : undefined,
            ethanolVndPerV15: dto.ethanolVndPerV15 !== undefined ? dec(dto.ethanolVndPerV15) : undefined,
            provisionalAmountBeforeVat: provisional !== undefined ? dec(provisional) : undefined,
            provisionalVatAmount: provisionalVat !== undefined ? dec(provisionalVat) : undefined,
            adjustmentInvoiceNo: dto.adjustmentInvoiceNo !== undefined ? dto.adjustmentInvoiceNo?.trim() || null : undefined,
            adjustmentInvoiceDate: date(dto.adjustmentInvoiceDate),
            note: dto.note !== undefined ? dto.note?.trim() || null : undefined,
        }
    }

    private async assertHaiLinh(orderId: string) {
        const order = await this.loadOrder(orderId)
        if (order.termProfile!.pricingMethod !== TermPricingMethod.HAI_LINH) {
            throw new BadRequestException({ code: 'TERM_NOT_HAI_LINH', message: 'Hồ sơ này không tính giá kiểu Hải Linh.' })
        }
        return order
    }

    async createInvoice(orderId: string, dto: UpsertTermSupplierInvoiceDto, actorId?: string | null) {
        await this.assertHaiLinh(orderId)
        const data = await this.invoiceData(orderId, dto)
        try {
            await this.prisma.purchaseTermSupplierInvoice.create({
                data: { ...data, purchaseOrderId: orderId, qtyActual: data.qtyActual, createdById: actorId ?? null } as Prisma.PurchaseTermSupplierInvoiceUncheckedCreateInput,
            })
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                throw new BadRequestException({ code: 'TERM_RECEIPT_ALREADY_INVOICED', message: 'Phiếu giao nhận này đã gắn với một hóa đơn khác.' })
            }
            throw error
        }
        await this.persist(orderId)
        return this.getSheet(orderId)
    }

    async updateInvoice(orderId: string, invoiceId: string, dto: UpsertTermSupplierInvoiceDto) {
        await this.assertHaiLinh(orderId)
        const current = await this.prisma.purchaseTermSupplierInvoice.findFirst({ where: { id: invoiceId, purchaseOrderId: orderId } })
        if (!current) throw new NotFoundException({ code: 'TERM_INVOICE_NOT_FOUND', message: 'Không tìm thấy hóa đơn.' })
        const data = await this.invoiceData(orderId, dto, current)
        await this.prisma.purchaseTermSupplierInvoice.update({ where: { id: invoiceId }, data: data as Prisma.PurchaseTermSupplierInvoiceUncheckedUpdateInput })
        await this.persist(orderId)
        return this.getSheet(orderId)
    }

    async deleteInvoice(orderId: string, invoiceId: string) {
        const deleted = await this.prisma.purchaseTermSupplierInvoice.deleteMany({ where: { id: invoiceId, purchaseOrderId: orderId } })
        if (!deleted.count) throw new NotFoundException({ code: 'TERM_INVOICE_NOT_FOUND', message: 'Không tìm thấy hóa đơn.' })
        return this.getSheet(orderId)
    }
}
