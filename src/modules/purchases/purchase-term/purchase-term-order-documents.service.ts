import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma, PurchaseBizType, PurchaseOrderStatus, PricingStageType, TermOrderDocumentSourceType, TermOrderDocumentStatus } from '@prisma/client'
import { createHash } from 'crypto'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { GenerateTermOrderDocumentDto, PrintTermOrderDocumentsDto } from './dto/print-term-order-documents.dto'
import { TERM_ORDER_TEMPLATES, termOrderTemplateOf } from './pricing/order-templates'
import { PurchaseOrderTemplatesService } from '../order-templates/purchase-order-templates.service'
import { fillPlaceholders, renderOrderTemplate, type OrderTemplateContent } from '../order-templates/order-template.definitions'

@Injectable()
export class PurchaseTermOrderDocumentsService {
    private readonly buyer = {
        name: 'CÔNG TY TNHH VT&TMXD THIÊN PHÚC',
        address: 'Số 09 - Triệu Quốc Đạt - Phường Hạc Thành - Tỉnh Thanh Hóa',
        phone: '0373.752971',
        fax: '0373.722038',
    }

    constructor(
        private readonly prisma: PrismaService,
        private readonly templates: PurchaseOrderTemplatesService,
    ) {}

    /**
     * Xem trước đơn đặt hàng theo mẫu của NCC (không lưu): danh sách mẫu dùng được, mẫu đang chọn và câu chữ đã điền.
     * NCC chưa có mẫu riêng thì content = null (in theo mẫu viết sẵn trong hệ thống).
     */
    async preview(purchaseOrderId: string, options: GenerateTermOrderDocumentDto = {}) {
        const order = await this.getOrder(purchaseOrderId)
        const snapshot = this.buildSnapshot(order, options)
        const templates = await this.templates.forSupplier(order.supplierCustomerId, 'TERM')
        const content = await this.resolveContent(order, snapshot.header, options, templates)
        return {
            templates: templates.map((t) => ({ id: t.id, name: t.name, scope: t.scope, isDefault: t.isDefault, sourceSheet: t.sourceSheet })),
            templateId: content?.templateId ?? 'SYSTEM',
            content,
        }
    }

    /** Điền mẫu đơn của NCC bằng số liệu của đơn, rồi chồng câu chữ người lập đã sửa riêng cho đơn này. */
    private async resolveContent(order: any, header: any, options: GenerateTermOrderDocumentDto, preloaded?: Awaited<ReturnType<PurchaseOrderTemplatesService['forSupplier']>>): Promise<OrderTemplateContent | null> {
        if (options.templateId === 'SYSTEM') return null
        const list = preloaded ?? (await this.templates.forSupplier(order.supplierCustomerId, 'TERM'))
        const t = options.templateId ? list.find((x) => x.id === options.templateId) : list[0]
        if (!t) return null
        const day = (v: any) => (v ? this.formatFullDate(new Date(v)) : null)
        const profile = order.termProfile ?? {}
        const factory = this.originText(order, options.originSource)
        const warehouses = [...new Set((order.lines ?? []).map((l: any) => l.receivingWarehouse?.name).filter(Boolean))].join(', ')
        const nf = (v: number) => v.toLocaleString('vi-VN', { maximumFractionDigits: 0 })
        const vars: Record<string, string | null> = {
            ncc: order.supplier?.name ?? null,
            hop_dong: header.contractNo ?? null,
            ngay_hop_dong: day(header.contractDate),
            phu_luc: header.appendixNo ?? null,
            kho_nhan: warehouses || null,
            dia_diem_nhan: header.deliveryLocation ?? (warehouses || null),
            ngay_nhan: day(order.expectedDate),
            nha_may: factory,
            laycan: options.laycan?.trim() || null,
            tau: profile.cargoVesselName ?? null,
            bill: day(profile.cargoBillDate),
            thanh_toan: header.paymentMethodText ?? null,
            so_luong: nf(this.toNumber(header.totalQtyLiter)),
            tong_tien: nf(this.toNumber(header.totalAmountVnd)),
            tong_tien_105: nf(Math.round(this.toNumber(header.totalAmountVnd) * 1.05)),
            so_don: header.documentNo ?? null,
            ngay_don: day(header.documentDate),
        }
        const content = renderOrderTemplate(PurchaseOrderTemplatesService.shape(t), vars)
        // Câu chữ sửa riêng cho đơn: vẫn điền các chỗ {…} còn lại (VD laycan nhập sau).
        const o = options.content ?? {}
        const fill = (x: string) => fillPlaceholders(x, vars)
        return {
            ...content,
            title: o.title?.trim() ? fill(o.title.trim()) : content.title,
            bases: o.bases ? o.bases.filter((x) => x.trim()).map(fill) : content.bases,
            intro: o.intro !== undefined ? (o.intro?.trim() ? fill(o.intro.trim()) : null) : content.intro,
            clauses: o.clauses ? o.clauses.filter((x) => x.trim()).map(fill) : content.clauses,
            signLeft: o.signLeft?.trim() ? fill(o.signLeft.trim()) : content.signLeft,
            signRight: o.signRight?.trim() ? fill(o.signRight.trim()) : content.signRight,
            laycan: options.laycan?.trim() || null,
        }
    }

    /** Lập đơn và trả bản để in (Hải Linh: gộp các sản phẩm cùng đề nghị mua hàng). */
    async generate(purchaseOrderId: string, options: GenerateTermOrderDocumentDto = {}) {
        const created = await this.createDocument(purchaseOrderId, options)
        return (await this.printable(created)).doc
    }

    private async createDocument(purchaseOrderId: string, options: GenerateTermOrderDocumentDto = {}) {
        const order = await this.getOrder(purchaseOrderId)
        // Câu chữ theo mẫu đơn của NCC (nếu có); không có thì in theo mẫu viết sẵn (templateCode).
        const snapshot = this.buildSnapshot(order, options)
        const content = await this.resolveContent(order, snapshot.header, options)
        if (content) {
            snapshot.header.templateCode = 'CUSTOM'
            ;(snapshot.header as any).content = content as unknown as Prisma.InputJsonValue
        }

        return this.prisma.$transaction(async (tx) => {
            await tx.purchaseTermOrderDocument.updateMany({
                where: {
                    purchaseOrderId,
                    status: TermOrderDocumentStatus.ACTIVE,
                },
                data: {
                    status: TermOrderDocumentStatus.SUPERSEDED,
                },
            })

            // Luồng TERM không có bước duyệt riêng: lập đơn đặt hàng là chốt đơn, mở bước giao nhận.
            if (order.status === PurchaseOrderStatus.DRAFT) {
                await tx.purchaseOrder.update({
                    where: { id: purchaseOrderId },
                    data: { status: PurchaseOrderStatus.APPROVED },
                })
            }

            return tx.purchaseTermOrderDocument.create({
                data: {
                    ...snapshot.header,
                    lines: {
                        create: snapshot.lines,
                    },
                },
                include: {
                    lines: {
                        orderBy: {
                            createdAt: 'asc',
                        },
                    },
                },
            })
        })
    }

    async detail(purchaseOrderId: string) {
        const document = await this.prisma.purchaseTermOrderDocument.findFirst({
            where: {
                purchaseOrderId,
                status: TermOrderDocumentStatus.ACTIVE,
            },
            include: {
                lines: {
                    orderBy: {
                        createdAt: 'asc',
                    },
                },
            },
            orderBy: {
                createdAt: 'desc',
            },
        })

        if (!document) {
            throw new NotFoundException('TERM_ORDER_DOCUMENT_NOT_FOUND')
        }

        return (await this.printable(document)).doc
    }

    /**
     * Hải Linh: một đề nghị mua hàng nhiều sản phẩm, mỗi sản phẩm một hồ sơ (thanh toán, giá, quyết toán riêng).
     * In thì gộp dòng của mọi hồ sơ cùng nhóm vào một tờ, số đề nghị theo hồ sơ đầu nhóm.
     */
    private async printable(document: any): Promise<{ doc: any; groupId: string | null }> {
        const base = this.toPrintDocument(document)
        // Chỉ hồ sơ Hải Linh có nhóm đề nghị (orderGroupId); in theo mẫu viết sẵn hay mẫu của NCC đều gộp.
        if (base.templateCode !== 'HAI_LINH' && base.templateCode !== 'CUSTOM') return { doc: base, groupId: null }
        const profile = await this.prisma.termPurchaseProfile.findUnique({ where: { purchaseOrderId: document.purchaseOrderId }, select: { orderGroupId: true } })
        const groupId = profile?.orderGroupId ?? null
        if (!groupId) return { doc: base, groupId: null }
        const docs = await this.prisma.purchaseTermOrderDocument.findMany({
            where: {
                status: TermOrderDocumentStatus.ACTIVE,
                purchaseOrder: { termProfile: { orderGroupId: groupId }, status: { not: PurchaseOrderStatus.CANCELLED } },
            },
            include: { lines: { orderBy: { createdAt: 'asc' } }, purchaseOrder: { select: { orderNo: true } } },
        })
        if (docs.length <= 1) return { doc: base, groupId }
        docs.sort((a, b) => (a.purchaseOrderId === groupId ? -1 : b.purchaseOrderId === groupId ? 1 : String(a.purchaseOrder.orderNo).localeCompare(String(b.purchaseOrder.orderNo))))
        const leader = docs[0]
        const lines = docs.flatMap((d) => this.toPrintDocument(d).lines)
        const totalQty = lines.reduce((t: number, l: any) => t + l.qtyLiter, 0)
        const totalAmount = lines.reduce((t: number, l: any) => t + l.amountVnd, 0)
        return {
            groupId,
            doc: {
                ...base,
                documentNo: leader.documentNo,
                documentDate: leader.documentDate,
                lines,
                totalQtyLiter: totalQty,
                amountVnd: totalAmount,
                totalAmountVnd: totalAmount,
                groupOrderNos: docs.map((d) => d.purchaseOrder.orderNo),
            },
        }
    }

    async printBatch(dto: PrintTermOrderDocumentsDto) {
        const ids = [...new Set(dto.ids || [])]

        if (!ids.length) {
            throw new BadRequestException('TERM_ORDER_DOCUMENT_IDS_REQUIRED')
        }

        if (ids.length > 100) {
            throw new BadRequestException('TERM_ORDER_DOCUMENT_PRINT_LIMIT_EXCEEDED')
        }

        const activeDocuments = await this.prisma.purchaseTermOrderDocument.findMany({
            where: {
                purchaseOrderId: {
                    in: ids,
                },
                status: TermOrderDocumentStatus.ACTIVE,
            },
            include: {
                lines: {
                    orderBy: {
                        createdAt: 'asc',
                    },
                },
            },
        })

        const byOrderId = new Map(activeDocuments.map((document) => [document.purchaseOrderId, document]))
        const skipped: Array<{ orderId: string; reason: string }> = []

        if (dto.autoGenerate) {
            for (const id of ids) {
                if (byOrderId.has(id)) continue

                try {
                    const created = await this.createDocument(id, dto.documentOptions ?? {})
                    byOrderId.set(id, created)
                } catch (error: any) {
                    skipped.push({
                        orderId: id,
                        reason: error?.message || 'Không đủ dữ liệu sinh đơn đặt hàng',
                    })
                }
            }
        } else {
            for (const id of ids) {
                if (!byOrderId.has(id)) {
                    skipped.push({
                        orderId: id,
                        reason: 'Chưa sinh đơn đặt hàng',
                    })
                }
            }
        }

        // Hồ sơ cùng một đề nghị mua hàng Hải Linh chỉ in một tờ.
        const items: any[] = []
        const printedGroups = new Set<string>()
        for (const id of ids) {
            const document = byOrderId.get(id)
            if (!document) continue
            const { doc, groupId } = await this.printable(document)
            if (groupId) {
                if (printedGroups.has(groupId)) continue
                printedGroups.add(groupId)
            }
            items.push(doc)
        }

        return { items, skipped }
    }

    private async getOrder(id: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: {
                id,
                bizType: PurchaseBizType.TERM,
            },
            include: {
                supplier: true,
                contract: true,
                termProfile: { include: { goodsOrigin: { select: { code: true, name: true } } } },
                lines: {
                    include: {
                        product: true,
                        receivingWarehouse: true,
                    },
                    orderBy: {
                        createdAt: 'asc',
                    },
                },
                pricingRuns: {
                    include: {
                        stages: {
                            include: {
                                lines: {
                                    include: {
                                        product: true,
                                    },
                                    orderBy: {
                                        createdAt: 'asc',
                                    },
                                },
                                costs: true,
                            },
                        },
                    },
                    orderBy: {
                        createdAt: 'desc',
                    },
                },
            },
        })

        if (!order) {
            throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
        }

        return order
    }

    private buildSnapshot(order: any, options: GenerateTermOrderDocumentDto = {}) {
        if (order.termProfile?.pricingMethod === 'HAI_LINH') {
            return this.buildHaiLinh(order, options)
        }

        const estimate = this.findEstimateStage(order)

        if (estimate) {
            return this.buildFromEstimate(order, estimate, options)
        }

        return this.buildDirect(order, options)
    }

    private findEstimateStage(order: any) {
        for (const run of order.pricingRuns || []) {
            const stage = (run.stages || []).find((item: any) => item.stageType === PricingStageType.ESTIMATE)
            if (stage) return stage
        }

        return null
    }

    private buildFromEstimate(order: any, stage: any, options: GenerateTermOrderDocumentDto = {}) {
        const qty = this.toNumber(stage.tankQtyLiter) || (stage.lines || []).reduce((sum: number, line: any) => sum + this.toNumber(line.qtyV15 ?? line.qtyActual), 0)
        const totalAmount = this.toNumber(stage.totalAmountVnd ?? stage.temporaryAmountVnd)
        const amountBeforeVat = this.toNumber(stage.temporaryAmountVnd ?? stage.totalAmountVnd)
        const vatRate = this.getVatRate(order)
        const unitPrice = qty > 0 ? totalAmount / qty : 0

        const lines = this.buildEstimateLines(stage, qty, totalAmount, unitPrice, vatRate)

        return {
            header: this.buildHeader(order, {
                sourceType: TermOrderDocumentSourceType.ESTIMATE_PRICING,
                sourcePricingStageId: stage.id,
                totalQtyLiter: qty,
                unitPriceVndPerLiter: unitPrice,
                amountVnd: amountBeforeVat,
                vatRate,
                totalAmountVnd: totalAmount,
                sourceHash: this.hash({
                    stageId: stage.id,
                    totalAmount,
                    qty,
                    unitPrice,
                    updatedAt: stage.updatedAt,
                    options,
                }),
                priceBasisNote: this.buildPriceBasisNote(stage),
            }, options),
            lines,
        }
    }

    private buildEstimateLines(stage: any, totalQty: number, totalAmount: number, unitPrice: number, vatRate: number) {
        const lines = stage.lines || []

        if (!lines.length) {
            return [
                {
                    productName: 'Hàng hóa TERM',
                    qtyLiter: new Prisma.Decimal(totalQty),
                    unitPriceVndPerLiter: new Prisma.Decimal(unitPrice),
                    amountVnd: new Prisma.Decimal(totalAmount),
                    vatRate: new Prisma.Decimal(vatRate),
                },
            ]
        }

        let assigned = 0
        // Số lít từng dòng theo tỷ lệ, sao cho cộng lại đúng bằng tổng trên bảng giá.
        const lineSum = lines.reduce((sum: number, line: any) => sum + this.toNumber(line.qtyV15 ?? line.qtyActual), 0)
        const scale = lineSum > 0 && totalQty > 0 ? totalQty / lineSum : 1
        let assignedQty = 0

        return lines.map((line: any, index: number) => {
            const rawQty = this.toNumber(line.qtyV15 ?? line.qtyActual) * scale
            const qty = index === lines.length - 1 ? totalQty - assignedQty : Math.round(rawQty)
            assignedQty += qty
            const amount = index === lines.length - 1 ? totalAmount - assigned : qty * unitPrice
            assigned += amount

            return {
                productId: line.productId,
                productCode: line.product?.code ?? null,
                productName: line.product?.name ?? 'Hàng hóa TERM',
                qtyLiter: new Prisma.Decimal(qty),
                unitPriceVndPerLiter: new Prisma.Decimal(unitPrice),
                amountVnd: new Prisma.Decimal(amount),
                vatRate: new Prisma.Decimal(vatRate),
            }
        })
    }

    /**
     * Hải Linh: không có bảng giá tạm tính, đơn đặt hàng theo giá bán lẻ − chiết khấu tạm tính
     * (đã gồm thuế GTGT, thuế BVMT, quỹ bình ổn). Giá chính thức tính sau theo từng hóa đơn NCC.
     */
    private buildHaiLinh(order: any, options: GenerateTermOrderDocumentDto = {}) {
        if (!order.lines?.length) {
            throw new BadRequestException('TERM_ORDER_LINES_REQUIRED')
        }
        const retail = this.toNumber(order.termProfile?.retailPriceVndPerLiter)
        const discount = this.toNumber(order.termProfile?.provisionalDiscountVndPerLiter)
        if (!(retail > 0)) {
            throw new BadRequestException({
                code: 'TERM_HAI_LINH_RETAIL_PRICE_REQUIRED',
                message: 'Nhập giá bán lẻ và chiết khấu tạm tính ở tab Bảng giá trước khi lập đơn đặt hàng.',
            })
        }
        const unitPrice = retail - discount
        const vatRate = this.getVatRate(order)
        const lines = order.lines.map((line: any) => {
            const qty = this.toNumber(line.orderedQty)
            return {
                productId: line.productId,
                productCode: line.product?.code ?? null,
                productName: line.product?.name ?? 'Hàng hóa TERM',
                qtyLiter: new Prisma.Decimal(qty),
                unitPriceVndPerLiter: new Prisma.Decimal(unitPrice),
                amountVnd: new Prisma.Decimal(Math.round(qty * unitPrice)),
                vatRate: new Prisma.Decimal(vatRate),
                retailPriceVndPerLiter: new Prisma.Decimal(retail),
                discountVndPerLiter: new Prisma.Decimal(discount),
                warehouseText: line.receivingWarehouse?.name ?? order.deliveryLocation ?? null,
                note: `Giá bán lẻ ${retail.toLocaleString('vi-VN')} − chiết khấu tạm tính ${discount.toLocaleString('vi-VN')}`,
            }
        })
        const totalQty = lines.reduce((sum: number, line: any) => sum + this.toNumber(line.qtyLiter), 0)
        const totalAmount = lines.reduce((sum: number, line: any) => sum + this.toNumber(line.amountVnd), 0)

        const header = this.buildHeader(order, {
            sourceType: TermOrderDocumentSourceType.DIRECT,
            sourcePricingStageId: null,
            totalQtyLiter: totalQty,
            unitPriceVndPerLiter: unitPrice,
            amountVnd: totalAmount,
            vatRate,
            totalAmountVnd: totalAmount,
            sourceHash: this.hash({
                haiLinh: { retail, discount },
                lines: order.lines.map((line: any) => ({ id: line.id, qty: line.orderedQty })),
                updatedAt: order.updatedAt,
                options,
            }),
        }, options)

        // Câu chữ theo mẫu đề nghị mua hàng của Hải Linh.
        const profile = order.termProfile ?? {}
        // Nguồn gốc hàng chọn ở đơn (danh mục) là chính; đơn cũ chưa chọn thì theo lựa chọn khi in, mặc định Bình Sơn.
        const factory = this.originText(order, options.originSource) ?? 'NMLD Bình Sơn'
        const bill = [
            profile.cargoBillDate ? `bill ${this.formatFullDate(profile.cargoBillDate)}` : null,
            profile.cargoVesselName ? `tàu ${profile.cargoVesselName}` : null,
        ].filter(Boolean).join(' ')
        header.priceBasisNote = `Giá thanh toán trên là giá tạm tính và sẽ được hai bên thống nhất sau khi có đủ giá của ${factory}${bill ? ` ${bill}` : ''}`
        header.deliveryTimeText = order.expectedDate ? `Dự kiến từ ngày ${this.formatFullDate(order.expectedDate)}` : null
        // Mục 6 (khi phụ lục cho chọn phương án giá), mỗi dòng một ý; mẫu in tách theo xuống dòng.
        const params = (profile.pricingParams ?? {}) as { priceChoice?: boolean }
        const laycan = bill ? ` theo ${bill}` : ''
        header.officialPriceNote = params.priceChoice
            ? [
                  `Sau khi có giá chính thức của ${factory} bên mua có quyền chọn một trong hai phương án giá như sau:`,
                  '6.1 Giá thanh toán theo chiết khấu như trên tại thời điểm xác nhận Đề nghị mua hàng;',
                  `6.2 Giá thanh toán sẽ theo giá chính thức của ${factory}${laycan}`,
              ].join('\n')
            : null
        header.includedTaxNote = 'Đơn giá trên đã bao gồm thuế GTGT, thuế BVMT và quỹ bình ổn'

        return { header, lines }
    }

    private buildDirect(order: any, options: GenerateTermOrderDocumentDto = {}) {
        if (!order.lines?.length) {
            throw new BadRequestException('TERM_ORDER_LINES_REQUIRED')
        }

        const lines = order.lines.map((line: any) => {
            const qty = this.toNumber(line.orderedQty)
            const unitBeforeVat = this.toNumber(line.unitPrice)
            const vatRate = this.toNumber(line.taxRate)
            const unitPrice = unitBeforeVat * (1 + vatRate / 100)
            const amount = qty * unitPrice

            if (qty <= 0 || unitPrice <= 0) {
                throw new BadRequestException('TERM_DIRECT_ORDER_PRICE_REQUIRED')
            }

            return {
                productId: line.productId,
                productCode: line.product?.code ?? null,
                productName: line.product?.name ?? 'Hàng hóa TERM',
                qtyLiter: new Prisma.Decimal(qty),
                unitPriceVndPerLiter: new Prisma.Decimal(unitPrice),
                amountVnd: new Prisma.Decimal(amount),
                vatRate: new Prisma.Decimal(vatRate),
            }
        })

        const totalQty = lines.reduce((sum: number, line: any) => sum + this.toNumber(line.qtyLiter), 0)
        const totalAmount = lines.reduce((sum: number, line: any) => sum + this.toNumber(line.amountVnd), 0)
        const unitPrice = totalQty > 0 ? totalAmount / totalQty : 0
        const vatRate = this.getVatRate(order)

        return {
            header: this.buildHeader(order, {
                sourceType: TermOrderDocumentSourceType.DIRECT,
                sourcePricingStageId: null,
                totalQtyLiter: totalQty,
                unitPriceVndPerLiter: unitPrice,
                amountVnd: totalAmount,
                vatRate,
                totalAmountVnd: totalAmount,
                sourceHash: this.hash({
                    lines: order.lines.map((line: any) => ({
                        id: line.id,
                        qty: line.orderedQty,
                        price: line.unitPrice,
                        tax: line.taxRate,
                    })),
                    updatedAt: order.updatedAt,
                    options,
                }),
                priceBasisNote: 'Giá thanh toán trên dựa trên giá nhập tại nhà máy',
            }, options),
            lines,
        }
    }

    private buildHeader(order: any, args: any, options: GenerateTermOrderDocumentDto = {}) {
        const nextVersion = (order.termOrderDocuments?.length || 0) + 1
        const paymentMethodText = options.paymentMethodText?.trim() || order.paymentNote || 'Chuyển khoản'
        const templateCode = termOrderTemplateOf(order)

        return {
            purchaseOrderId: order.id,
            sourceType: args.sourceType,
            sourcePricingStageId: args.sourcePricingStageId,
            templateCode,
            documentNo: this.buildDocumentNo(order) + TERM_ORDER_TEMPLATES[templateCode].numberSuffix,
            documentDate: this.toDateOnly(order.orderDate || new Date()),
            buyerName: this.buyer.name,
            buyerAddress: this.buyer.address,
            buyerPhone: this.buyer.phone,
            buyerFax: this.buyer.fax,
            supplierName: order.supplier?.name ?? '',
            supplierAddress: order.supplier?.billingAddress ?? order.supplier?.shippingAddress ?? null,
            supplierPhone: order.supplier?.contactPhone ?? null,
            contractNo: order.contractNo ?? order.contract?.code ?? null,
            contractDate: order.contract?.startDate ? this.toDateOnly(order.contract.startDate) : null,
            appendixNo: (order.termProfile?.appendixNo as string | null | undefined)?.trim() || null,
            deliveryTimeText: (order.expectedDate ? `Dự kiến ngày ${this.formatShortDate(order.expectedDate)}` : null) as string | null,
            deliveryLocation: this.buildDeliveryLocation(order, options.deliveryMode),
            deliveryMode: options.deliveryMode ?? null,
            paymentMethodText,
            priceBasisNote: this.buildOriginPriceBasisNote(options.originSource, args.priceBasisNote) as string | null,
            officialPriceNote: 'Đơn giá thanh toán sẽ điều chỉnh khi có giá chính thức của nhà máy' as string | null,
            includedTaxNote: 'Đơn giá trên đã bao gồm thuế GTGT, thuế BVMT và quỹ bình ổn' as string | null,
            totalQtyLiter: new Prisma.Decimal(args.totalQtyLiter),
            unitPriceVndPerLiter: new Prisma.Decimal(args.unitPriceVndPerLiter),
            amountVnd: new Prisma.Decimal(args.amountVnd),
            vatRate: new Prisma.Decimal(args.vatRate),
            totalAmountVnd: new Prisma.Decimal(args.totalAmountVnd),
            version: nextVersion,
            sourceHash: args.sourceHash,
            status: TermOrderDocumentStatus.ACTIVE,
        }
    }

    private buildDocumentNo(order: any) {
        const raw = String(order.orderNo || '').replace(/^TE/i, '').replace(/^-/, '')
        return raw ? `${raw}/ĐH-TP` : `ĐH-TP/${Date.now()}`
    }

    private buildPriceBasisNote(stage: any) {
        const parts: string[] = ['Giá thanh toán trên dựa trên giá nhập tại nhà máy']
        const transportFee = this.toNumber(stage.transportFeeVnd)
        const extraCost = this.toNumber(stage.extraCostVndPerLiter)
        const storageFee = this.toNumber(stage.storageFeeVnd)

        if (transportFee > 0) parts.push('đã bao gồm cước vận chuyển')
        else if (transportFee < 0) parts.push('không bao gồm cước vận chuyển')

        if (extraCost > 0) parts.push('đã bao gồm chi phí khác')
        if (storageFee > 0) parts.push('đã bao gồm phí thuê kho và hao hụt tồn chứa bơm rót')

        return parts.join(', ')
    }

    private buildDeliveryLocation(order: any, deliveryMode?: GenerateTermOrderDocumentDto['deliveryMode']) {
        if (deliveryMode === 'FACTORY') return 'Nhà máy'
        const warehouseName = order.lines?.[0]?.receivingWarehouse?.name
        if (deliveryMode === 'WAREHOUSE') return order.deliveryLocation ?? warehouseName ?? 'Kho'
        return order.deliveryLocation ?? warehouseName ?? null
    }

    /** Tên nguồn hàng in trên đơn: lấy từ danh mục Nguồn gốc hàng của đơn, không có thì theo lựa chọn cũ khi in. */
    private originText(order: any, originSource?: GenerateTermOrderDocumentDto['originSource']): string | null {
        const name = (order.termProfile?.goodsOrigin?.name as string | undefined)?.trim()
        if (name) return name
        if (originSource === 'BINH_SON') return 'NMLD Bình Sơn'
        if (originSource === 'NGHI_SON') return 'NMLD Nghi Sơn'
        if (originSource === 'IMPORT') return 'hàng nhập khẩu'
        return null
    }

    private buildOriginPriceBasisNote(originSource?: GenerateTermOrderDocumentDto['originSource'], fallback?: string | null) {
        if (originSource === 'BINH_SON') {
            return 'Giá thanh toán trên dựa trên giá nhập tại Nhà máy lọc dầu Bình Sơn'
        }
        if (originSource === 'NGHI_SON') {
            return 'Giá thanh toán trên dựa trên giá nhập tại NMLD Nghi Sơn'
        }
        if (originSource === 'IMPORT') {
            return 'Giá thanh toán trên dựa trên giá nhập khẩu'
        }
        return fallback ?? 'Giá thanh toán trên dựa trên giá nhập tại nhà máy'
    }

    private getVatRate(order: any) {
        return this.toNumber(order.lines?.[0]?.taxRate)
    }

    private toPrintDocument(document: any) {
        return {
            id: document.id,
            purchaseOrderId: document.purchaseOrderId,
            sourceType: document.sourceType,
            sourcePricingStageId: document.sourcePricingStageId,
            templateCode: document.templateCode ?? 'STANDARD',
            content: document.content ?? null,
            documentNo: document.documentNo,
            documentDate: document.documentDate,
            buyerName: document.buyerName,
            buyerAddress: document.buyerAddress,
            buyerPhone: document.buyerPhone,
            buyerFax: document.buyerFax,
            supplierName: document.supplierName,
            supplierAddress: document.supplierAddress,
            supplierPhone: document.supplierPhone,
            contractNo: document.contractNo,
            contractDate: document.contractDate,
            appendixNo: document.appendixNo,
            deliveryTimeText: document.deliveryTimeText,
            deliveryLocation: document.deliveryLocation,
            paymentMethodText: document.paymentMethodText,
            priceBasisNote: document.priceBasisNote,
            officialPriceNote: document.officialPriceNote,
            includedTaxNote: document.includedTaxNote,
            totalQtyLiter: this.toNumber(document.totalQtyLiter),
            unitPriceVndPerLiter: this.toNumber(document.unitPriceVndPerLiter),
            amountVnd: this.toNumber(document.amountVnd),
            vatRate: this.toNumber(document.vatRate),
            totalAmountVnd: this.toNumber(document.totalAmountVnd),
            status: document.status,
            version: document.version,
            lines: (document.lines || []).map((line: any) => ({
                id: line.id,
                productId: line.productId,
                productCode: line.productCode,
                productName: line.productName,
                qtyLiter: this.toNumber(line.qtyLiter),
                unitPriceVndPerLiter: this.toNumber(line.unitPriceVndPerLiter),
                amountVnd: this.toNumber(line.amountVnd),
                vatRate: this.toNumber(line.vatRate),
                retailPriceVndPerLiter: line.retailPriceVndPerLiter == null ? null : this.toNumber(line.retailPriceVndPerLiter),
                discountVndPerLiter: line.discountVndPerLiter == null ? null : this.toNumber(line.discountVndPerLiter),
                warehouseText: line.warehouseText ?? null,
                note: line.note,
            })),
        }
    }

    private toNumber(value: any) {
        if (value === null || value === undefined) return 0
        const n = Number(value)
        return Number.isFinite(n) ? n : 0
    }

    private hash(value: unknown) {
        return createHash('sha256').update(JSON.stringify(value)).digest('hex')
    }

    private toDateOnly(value: Date) {
        return new Date(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()))
    }

    private formatFullDate(value: Date) {
        const d = new Date(value)
        return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`
    }

    private formatShortDate(value: Date) {
        const day = String(value.getDate()).padStart(2, '0')
        const month = String(value.getMonth() + 1).padStart(2, '0')
        return `${day}/${month}`
    }
}
