import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common'
import { GoodsReceiptStatus, PricingRunStatus, Prisma, PurchaseBizType, PurchaseOrderStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { UploadService } from 'src/modules/uploads/uploads.service'
import { CreateTermGoodsReceiptDto } from './dto/create-term-goods-receipt.dto'
import { UpdateTermGoodsReceiptDto } from './dto/update-term-goods-receipt.dto'
import pdf = require('pdf-parse')
import Tesseract = require('tesseract.js')
import { GoodsReceiptPostingService } from 'src/modules/inventory/goods-receipt-posting.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { PURCHASE_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { PurchaseTermPricingService } from './purchase-term-pricing.service'
import { PurchaseTermFilesService } from './purchase-term-files.service'
import { PurchaseTermHaiLinhService } from './purchase-term-hai-linh.service'
import { SalesWarehouseScopeService, type ScopedActor } from 'src/modules/sales/sales-warehouse-scope.service'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { ReviewReceiptAdjustmentDto } from './dto/receipt-adjustment.dto'

type TermReceiptDocumentTemplate = 'TEMPLATE_1' | 'TEMPLATE_2'

/** Số file chứng từ tối đa khi tạo một phiếu giao nhận. */
export const MAX_RECEIPT_FILES = 3

@Injectable()
export class PurchaseTermReceiptsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly uploadService: UploadService,
        private readonly receiptPosting: GoodsReceiptPostingService,
        private readonly notificationOutbox: NotificationOutboxService,
        private readonly pricing: PurchaseTermPricingService,
        private readonly files: PurchaseTermFilesService,
        private readonly haiLinh: PurchaseTermHaiLinhService,
        private readonly warehouseScope: SalesWarehouseScopeService,
    ) {}

    /** Ngày bill đổi thì bảng sếp đã lưu tự lấy lại Platts T±5 quanh ngày mốc mới (lỗi ở đây không chặn việc lưu phiếu). */
    private async syncBossSheet(orderId?: string | null) {
        if (!orderId) return
        try {
            await this.pricing.refreshBossSheetPlatts(orderId)
        } catch (error) {
            console.error('refreshBossSheetPlatts failed', orderId, error)
        }
    }

    private toDateOnly(value?: string | Date | null): Date | undefined {
        if (!value) return undefined
        if (value instanceof Date) return value
        return new Date(`${value}T00:00:00.000Z`)
    }

    private toNumber(value: any): number | undefined {
        if (value === null || value === undefined) return undefined
        const num = Number(value)
        return Number.isFinite(num) ? num : undefined
    }

    private async generateReceiptNo(tx: Prisma.TransactionClient): Promise<string> {
        const now = new Date()
        const y = now.getFullYear()
        const m = String(now.getMonth() + 1).padStart(2, '0')
        const prefix = `GRTERM${y}${m}`

        const count = await tx.goodsReceipt.count({
            where: {
                receiptNo: {
                    startsWith: prefix,
                },
            },
        })

        return `${prefix}-${String(count + 1).padStart(4, '0')}`
    }

    /**
     * Lít thực tế ghi tồn kho khi nhập: mặc định = lượng lên bồn. Hải Linh: mua phần cố định tại kho NCC nên
     * nhập kho đúng "số lượng được rút tạm tính" (số lít mua theo hóa đơn L1), không lấy lượng lên bồn.
     */
    private async stockActualQty(orderId: string, termQty: { tankQty: number; temporaryWithdrawQty: number }) {
        const profile = await this.prisma.termPurchaseProfile.findUnique({ where: { purchaseOrderId: orderId }, select: { pricingMethod: true } })
        return profile?.pricingMethod === 'HAI_LINH' ? termQty.temporaryWithdrawQty : termQty.tankQty
    }

    private buildTermQuantityFields(dto: Partial<CreateTermGoodsReceiptDto>, fallbackBillQty?: Prisma.Decimal | number | null) {
        const tankQty = Number(dto.tankQty ?? dto.qty ?? 0)
        const billQty = Number(dto.billQty ?? fallbackBillQty ?? tankQty)
        const temporaryWithdrawQty = Number(dto.temporaryWithdrawQty ?? dto.standardQtyV15 ?? tankQty)
        const billToTankLossQty = Number(dto.billToTankLossQty ?? Math.max(billQty - tankQty, 0))
        const billQtyV15 = this.toNumber(dto.billQtyV15) ?? null
        const tankQtyV15 = this.toNumber(dto.tankQtyV15) ?? null
        const billToTankLossQtyV15 =
            this.toNumber(dto.billToTankLossQtyV15) ??
            (billQtyV15 !== null && tankQtyV15 !== null ? Math.max(billQtyV15 - tankQtyV15, 0) : null)

        return {
            billQty,
            tankQty,
            temporaryWithdrawQty,
            billToTankLossQty,
            billQtyV15,
            tankQtyV15,
            billToTankLossQtyV15,
            billDate: this.toDateOnly(dto.billDate) ?? null,
            tankDate: this.toDateOnly(dto.tankDate) ?? null,
            factoryBarrelQty: this.toNumber(dto.factoryBarrelQty) ?? null,
        }
    }

    private decimalOrNull(value: number | null) {
        return value === null ? null : new Prisma.Decimal(value)
    }

    private normalizeReceiptTemplate(value?: string | null): TermReceiptDocumentTemplate | null {
        if (value === 'TEMPLATE_1' || value === 'TEMPLATE_2') return value
        return null
    }

    private assertSupportedFile(file: Express.Multer.File) {
        if (!file) throw new BadRequestException('TERM_RECEIPT_DOCUMENT_FILE_REQUIRED')
        const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp']
        if (!allowed.includes(file.mimetype)) {
            throw new BadRequestException('TERM_RECEIPT_DOCUMENT_FILE_TYPE_NOT_ALLOWED')
        }
    }

    private async extractDocumentText(file: Express.Multer.File) {
        this.assertSupportedFile(file)

        if (file.mimetype === 'application/pdf') {
            const parsed = await pdf(file.buffer)
            return parsed.text || ''
        }

        const result = await Tesseract.recognize(file.buffer, 'vie+eng', {
            cachePath: '.cache/tesseract',
        } as any)

        return result.data.text || ''
    }

    private normalizeOcrText(value: string) {
        return value
            .replace(/\r/g, '\n')
            .replace(/[|]/g, ' ')
            .replace(/[，]/g, ',')
            .replace(/[–—]/g, '-')
    }

    private parseFlexibleNumber(value?: string | null): number | undefined {
        if (!value) return undefined
        const cleaned = value.replace(/[^\d,.]/g, '').trim()
        if (!cleaned) return undefined

        const hasComma = cleaned.includes(',')
        const hasDot = cleaned.includes('.')
        let normalized = cleaned

        if (hasComma && hasDot) normalized = cleaned.replace(/\./g, '').replace(',', '.')
        else if (hasComma) normalized = cleaned.replace(/\./g, '').replace(',', '.')
        else if (hasDot) {
            const parts = cleaned.split('.')
            normalized = parts.length > 2 || parts[parts.length - 1]?.length === 3 ? cleaned.replace(/\./g, '') : cleaned
        }

        const numberValue = Number(normalized)
        return Number.isFinite(numberValue) ? numberValue : undefined
    }

    private extractNumberAfter(text: string, pattern: RegExp): number | undefined {
        const match = text.match(pattern)
        return this.parseFlexibleNumber(match?.[1])
    }

    private extractDecimalCandidates(text: string) {
        const matches = text.match(/\d{1,3}(?:\.\d{3})*,\d{3}/g) ?? []
        return matches.map((item) => this.parseFlexibleNumber(item)).filter((item): item is number => item !== undefined)
    }

    private parseTemplate1(text: string) {
        const normalized = this.normalizeOcrText(text)
        let actualM3 =
            this.extractNumberAfter(normalized, /M3\s*th[ưư]c\s*t[ếe]\s*[:\s]*([\d.,]+)/i) ??
            this.extractNumberAfter(normalized, /M3\s*thuc\s*te\s*[:\s]*([\d.,]+)/i)
        let v15M3 =
            this.extractNumberAfter(normalized, /M3\s*\(?t[ạa]i\s*15[°\s]*C\)?\s*[:\s]*([\d.,]+)/i) ??
            this.extractNumberAfter(normalized, /M3\s*\(?tai\s*15[°\s]*C\)?\s*[:\s]*([\d.,]+)/i)

        if (actualM3 === undefined || v15M3 === undefined) {
            const tableStart = normalized.search(/Bbls|th[uù]ng|M3\s*\(?t/i)
            const tableText = tableStart >= 0 ? normalized.slice(tableStart, tableStart + 1200) : normalized
            const candidates = this.extractDecimalCandidates(tableText).filter((item) => item > 100)
            if (candidates.length >= 4) {
                v15M3 = v15M3 ?? candidates[1]
                actualM3 = actualM3 ?? candidates[3]
            }
        }

        const tankQty = actualM3 !== undefined ? Math.round(actualM3 * 1000) : undefined
        const v15Qty = v15M3 !== undefined ? Math.round(v15M3 * 1000) : undefined
        const temporaryWithdrawQty = v15Qty ?? tankQty
        const billQty = tankQty

        return {
            billQty,
            tankQty,
            temporaryWithdrawQty,
            billToTankLossQty: billQty !== undefined && tankQty !== undefined ? Math.max(billQty - tankQty, 0) : undefined,
            billQtyV15: v15Qty,
            tankQtyV15: v15Qty,
            billToTankLossQtyV15: v15Qty !== undefined ? 0 : undefined,
        }
    }

    private parseTemplate2(text: string) {
        const normalized = this.normalizeOcrText(text)
        const actualLiter =
            this.extractNumberAfter(normalized, /nhi[ệe]t\s*đ[ộo]\s*th[ựu]c\s*t[ếe]\s*[:\s]*([\d.,]+)/i) ??
            this.extractNumberAfter(normalized, /nhiet\s*do\s*thuc\s*te\s*[:\s]*([\d.,]+)/i)
        const v15Liter =
            this.extractNumberAfter(normalized, /15\s*[°o]?\s*C\s*[:\s]*([\d.,]+)/i) ??
            this.extractNumberAfter(normalized, /15C\s*[:\s]*([\d.,]+)/i)

        const billQty = actualLiter
        const tankQty = actualLiter
        const temporaryWithdrawQty = v15Liter ?? actualLiter

        return {
            billQty,
            tankQty,
            temporaryWithdrawQty,
            billToTankLossQty: billQty !== undefined && tankQty !== undefined ? Math.max(billQty - tankQty, 0) : undefined,
            billQtyV15: v15Liter,
            tankQtyV15: v15Liter,
            billToTankLossQtyV15: v15Liter !== undefined ? 0 : undefined,
        }
    }

    async importReceiptDocumentPreview(file: Express.Multer.File, template: string) {
        const normalizedTemplate = this.normalizeReceiptTemplate(template)
        if (!normalizedTemplate) throw new BadRequestException('TERM_RECEIPT_DOCUMENT_TEMPLATE_REQUIRED')

        const text = await this.extractDocumentText(file)
        const fields = normalizedTemplate === 'TEMPLATE_1' ? this.parseTemplate1(text) : this.parseTemplate2(text)

        const warnings: string[] = []
        if (!fields.billQty) warnings.push('Không đọc được số lượng hàng trên bill')
        if (!fields.tankQty) warnings.push('Không đọc được số lượng hàng lên bồn kho')
        if (!fields.temporaryWithdrawQty) warnings.push('Không đọc được số lượng hàng được rút tạm tính')

        return {
            template: normalizedTemplate,
            fields,
            warnings,
            rawText: text.slice(0, 4000),
        }
    }

    private receiptInclude = Prisma.validator<Prisma.GoodsReceiptInclude>()({
        supplier: true,
        warehouse: true,
        purchaseOrder: true,
        adjustmentRequests: { orderBy: { createdAt: 'desc' }, take: 1 },
        lines: {
            orderBy: { lineNo: 'asc' },
            include: {
                product: true,
                purchaseOrderLine: {
                    include: {
                        product: true,
                        receivingWarehouse: true,
                    },
                },
            },
        },
    })

    private mapReceipt(receipt: any) {
        const line = receipt.lines?.[0] ?? null
        const purchaseOrderLine = line?.purchaseOrderLine
            ? {
                  ...line.purchaseOrderLine,
                  supplierLocationId: line.purchaseOrderLine.receivingWarehouseId,
                  supplierLocation: line.purchaseOrderLine.receivingWarehouse,
              }
            : null
        return {
            ...receipt,
            supplierLocationId: receipt.warehouseId,
            supplierLocation: receipt.warehouse,
            purchaseOrderLineId: line?.purchaseOrderLineId ?? null,
            purchaseOrderLine,
            productId: line?.productId ?? null,
            product: line?.product ?? null,
            qty: line?.actualQty ?? null,
            standardQtyV15: line?.v15Qty ?? null,
            tempC: line?.temperatureC ?? null,
            density: line?.density ?? null,
            billQty: line?.billQty ?? null,
            tankQty: line?.tankQty ?? null,
            temporaryWithdrawQty: line?.temporaryWithdrawQty ?? null,
            billToTankLossQty: line?.billToTankLossQty ?? null,
            billQtyV15: line?.billQtyV15 ?? null,
            tankQtyV15: line?.tankQtyV15 ?? null,
            billToTankLossQtyV15: line?.billToTankLossQtyV15 ?? null,
            billDate: line?.billDate ?? null,
            tankDate: line?.tankDate ?? null,
            factoryBarrelQty: line?.factoryBarrelQty ?? null,
        }
    }

    /** files: tối đa 3 file; file đầu là chứng từ gốc của phiếu, các file sau lưu vào mục 10 hồ sơ kèm số phiếu. */
    async create(orderId: string, dto: CreateTermGoodsReceiptDto, files: Express.Multer.File[] = []) {
        if (files.length > MAX_RECEIPT_FILES) {
            throw new BadRequestException({ code: 'TERM_RECEIPT_TOO_MANY_FILES', message: `Mỗi phiếu giao nhận lưu tối đa ${MAX_RECEIPT_FILES} file.` })
        }
        const [file, ...extraFiles] = files
        const order = await this.prisma.purchaseOrder.findFirst({
            where: {
                id: orderId,
                bizType: PurchaseBizType.TERM,
            },
            include: {
                lines: {
                    include: {
                        product: true,
                        receivingWarehouse: true,
                    },
                },
            },
        })

        if (!order) {
            throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
        }

        // TERM không có bước duyệt riêng: đơn còn nháp (chưa lập đơn đặt hàng) mà đã giao nhận thì coi như chốt đơn.
        if (order.status === PurchaseOrderStatus.COMPLETED || order.status === PurchaseOrderStatus.CANCELLED) {
            throw new BadRequestException({
                code: 'TERM_PURCHASE_ORDER_NOT_READY_FOR_RECEIPT',
                message: `Đơn ${order.orderNo} đã ${order.status === PurchaseOrderStatus.COMPLETED ? 'hoàn tất' : 'hủy'}, không thêm phiếu giao nhận được.`,
            })
        }

        const line = order.lines.find((x) => x.id === dto.purchaseOrderLineId)

        if (!line) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_LINE_NOT_FOUND')
        }

        if (dto.productId !== line.productId) {
            throw new BadRequestException('RECEIPT_PRODUCT_NOT_MATCH_ORDER_LINE')
        }

        const supplierLocationId = dto.supplierLocationId || line.receivingWarehouseId

        if (!supplierLocationId) {
            throw new BadRequestException('SUPPLIER_LOCATION_REQUIRED')
        }

        if (line.receivingWarehouseId && supplierLocationId !== line.receivingWarehouseId) {
            throw new BadRequestException('RECEIPT_LOCATION_NOT_MATCH_ORDER_LINE')
        }

        const termQty = this.buildTermQuantityFields(dto, line.orderedQty)
        const stockQty = await this.stockActualQty(order.id, termQty)

        if (termQty.tankQty <= 0) {
            throw new BadRequestException('TERM_GOODS_RECEIPT_INVALID_QTY')
        }

        if (file) this.assertSupportedFile(file)
        extraFiles.forEach((extra) => this.files.assertAllowed(extra))
        // File chứng từ lưu vào thư mục hồ sơ trên Drive, đặt tên theo mục 10 (BB giao nhận tại kho).
        let sourceFile: Awaited<ReturnType<PurchaseTermFilesService['upload']>> | null = null
        if (file) {
            const seq = await this.prisma.goodsReceipt.count({ where: { purchaseOrderId: order.id, sourceFileUrl: { not: null } } })
            sourceFile = await this.files.upload(await this.files.orderInfo(order.id), file, { itemNo: 10, seq: seq + 1 })
        }

        const receipt = await this.prisma.$transaction(async (tx) => {
            const receiptNo = await this.generateReceiptNo(tx)
            const warehouse = await tx.warehouse.findUnique({
                where: { id: supplierLocationId },
                select: { legalEntity: { select: { partyId: true } } },
            })
            if (!warehouse) throw new BadRequestException('SUPPLIER_LOCATION_NOT_FOUND')

            if (order.status === PurchaseOrderStatus.DRAFT) {
                await tx.purchaseOrder.updateMany({
                    where: { id: order.id, status: PurchaseOrderStatus.DRAFT },
                    data: { status: PurchaseOrderStatus.APPROVED },
                })
            }

            return tx.goodsReceipt.create({
                data: {
                    receiptNo,
                    supplierCustomerId: order.supplierCustomerId,
                    warehouseId: supplierLocationId,
                    receiptDate: this.toDateOnly(dto.receiptDate)!,
                    receiptDocumentTemplate: this.normalizeReceiptTemplate(dto.receiptDocumentTemplate),
                    sourceFileName: sourceFile?.originalName ?? null,
                    sourceFileUrl: sourceFile?.url ?? null,
                    sourceFileMimeType: sourceFile?.mimeType ?? null,
                    sourceFileSizeBytes: sourceFile?.sizeBytes ?? null,
                    sourceFileChecksum: sourceFile?.checksum ?? null,
                    vehicleId: dto.vehicleId ?? null,
                    driverId: dto.driverId ?? null,
                    shippingFee: dto.shippingFee !== undefined && dto.shippingFee !== null ? new Prisma.Decimal(dto.shippingFee) : new Prisma.Decimal(0),
                    note: dto.note?.trim() || null,
                    status: GoodsReceiptStatus.DRAFT,
                    purchaseOrderId: order.id,
                    lines: {
                        create: {
                            lineNo: 1,
                            purchaseOrderLineId: line.id,
                            productId: line.productId,
                            ownerPartyId: warehouse.legalEntity.partyId,
                            actualQty: new Prisma.Decimal(stockQty),
                            v15Qty: new Prisma.Decimal(termQty.temporaryWithdrawQty),
                            temperatureC:
                                dto.tempC !== undefined && dto.tempC !== null ? new Prisma.Decimal(dto.tempC) : null,
                            density:
                                dto.density !== undefined && dto.density !== null ? new Prisma.Decimal(dto.density) : null,
                            billQty: new Prisma.Decimal(termQty.billQty),
                            tankQty: new Prisma.Decimal(termQty.tankQty),
                            temporaryWithdrawQty: new Prisma.Decimal(termQty.temporaryWithdrawQty),
                            billToTankLossQty: new Prisma.Decimal(termQty.billToTankLossQty),
                            billQtyV15: this.decimalOrNull(termQty.billQtyV15),
                            tankQtyV15: this.decimalOrNull(termQty.tankQtyV15),
                            billToTankLossQtyV15: this.decimalOrNull(termQty.billToTankLossQtyV15),
                            billDate: termQty.billDate,
                            tankDate: termQty.tankDate,
                            factoryBarrelQty: this.decimalOrNull(termQty.factoryBarrelQty),
                        },
                    },
                },
                include: this.receiptInclude,
            })
        }).catch(async (error) => {
            if (sourceFile) await this.files.remove([sourceFile.url])
            throw error
        })

        // Phiếu đã lưu; file thêm lỗi thì báo để mở phiếu thêm lại, không bắt lưu lại phiếu (tránh tạo trùng).
        let attachmentWarning: string | null = null
        if (extraFiles.length) {
            try {
                await this.addAttachments(receipt.id, extraFiles)
            } catch (error: any) {
                console.error('term receipt extra files failed', receipt.id, error)
                const reason = error?.response?.message || error?.message || 'lỗi không xác định'
                attachmentWarning = `Đã lưu phiếu ${receipt.receiptNo} nhưng chưa lưu được ${extraFiles.length} file đính kèm (${reason}). Mở phiếu để thêm lại file.`
            }
        }

        return { ...this.mapReceipt(receipt), attachmentWarning }
    }

    async listByOrder(orderId: string) {
        const receipts = await this.prisma.goodsReceipt.findMany({
            where: {
                purchaseOrderId: orderId,
                purchaseOrder: {
                    bizType: PurchaseBizType.TERM,
                },
            },
            include: this.receiptInclude,
            orderBy: {
                createdAt: 'desc',
            },
        })
        return receipts.map((receipt) => this.mapReceipt(receipt))
    }

    private async receiptForFile(id: string) {
        const receipt = await this.prisma.goodsReceipt.findFirst({
            where: { id, purchaseOrder: { bizType: PurchaseBizType.TERM } },
            select: { id: true, status: true, purchaseOrderId: true, sourceFileUrl: true },
        })
        if (!receipt?.purchaseOrderId) throw new NotFoundException('TERM_GOODS_RECEIPT_NOT_FOUND')
        if (receipt.status === GoodsReceiptStatus.VOID) throw new BadRequestException('TERM_GOODS_RECEIPT_ALREADY_VOID')
        return receipt as typeof receipt & { purchaseOrderId: string }
    }

    /** Gắn hoặc thay file chứng từ: lưu vào thư mục hồ sơ trên Drive (tên theo mục 10), file cũ vào thùng rác. */
    async replaceSourceFile(id: string, file: Express.Multer.File) {
        if (!file) throw new BadRequestException({ code: 'FILE_REQUIRED', message: 'Chọn file chứng từ.' })
        const receipt = await this.receiptForFile(id)
        // Số thứ tự theo vị trí phiếu trong hồ sơ, thay nhiều lần vẫn giữ nguyên.
        const siblings = await this.prisma.goodsReceipt.findMany({
            where: { purchaseOrderId: receipt.purchaseOrderId },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
        })
        const seq = siblings.findIndex((x) => x.id === id) + 1
        const saved = await this.files.upload(await this.files.orderInfo(receipt.purchaseOrderId), file, { itemNo: 10, seq })
        try {
            await this.prisma.goodsReceipt.update({
                where: { id },
                data: {
                    sourceFileName: saved.originalName,
                    sourceFileUrl: saved.url,
                    sourceFileMimeType: saved.mimeType,
                    sourceFileSizeBytes: saved.sizeBytes,
                    sourceFileChecksum: saved.checksum,
                },
            })
        } catch (error) {
            await this.files.remove([saved.url])
            throw error
        }
        await this.files.remove([receipt.sourceFileUrl])
        return this.findById(id)
    }

    async removeSourceFile(id: string) {
        const receipt = await this.receiptForFile(id)
        await this.prisma.goodsReceipt.update({
            where: { id },
            data: { sourceFileName: null, sourceFileUrl: null, sourceFileMimeType: null, sourceFileSizeBytes: null, sourceFileChecksum: null },
        })
        await this.files.remove([receipt.sourceFileUrl])
        return this.findById(id)
    }

    /** File bổ sung dùng chung mục 10 của hồ sơ, gắn rõ số phiếu; không thay file gốc. */
    async listAttachments(id: string) {
        const receipt = await this.findById(id)
        const extra = await this.prisma.purchaseTermDossierFile.findMany({
            where: { purchaseOrderId: receipt.purchaseOrderId!, itemNo: 10, note: `Phiếu giao nhận ${receipt.receiptNo}` }, orderBy: { createdAt: 'asc' },
        })
        return [
            ...(receipt.sourceFileUrl ? [{ id: `source:${id}`, fileName: receipt.sourceFileName || 'Chứng từ gốc', fileUrl: receipt.sourceFileUrl, mimeType: receipt.sourceFileMimeType, sizeBytes: receipt.sourceFileSizeBytes }] : []),
            ...extra.map((file) => ({ id: file.id, fileName: file.fileName, fileUrl: file.fileUrl, mimeType: file.mimeType, sizeBytes: file.sizeBytes })),
        ]
    }

    async addAttachments(id: string, attachments: Express.Multer.File[]) {
        await this.receiptForFile(id)
        if (!attachments?.length) throw new BadRequestException({ code: 'FILE_REQUIRED', message: 'Chọn file để đính kèm.' })
        attachments.forEach((file) => this.files.assertAllowed(file))
        const receipt = await this.findById(id)
        const note = `Phiếu giao nhận ${receipt.receiptNo}`
        const existing = await this.prisma.purchaseTermDossierFile.findMany({ where: { purchaseOrderId: receipt.purchaseOrderId!, itemNo: 10 } })
        const known = new Set([receipt.sourceFileChecksum, ...existing.filter((file) => file.note === note).map((file) => file.fileChecksum)].filter(Boolean))
        const info = await this.files.orderInfo(receipt.purchaseOrderId!)
        const saved: Awaited<ReturnType<PurchaseTermFilesService['upload']>>[] = []
        try {
            for (const file of attachments) {
                const checksum = this.files.checksum(file.buffer)
                if (known.has(checksum)) continue
                known.add(checksum)
                saved.push(await this.files.upload(info, file, { itemNo: 10, seq: existing.length + saved.length + 1, extra: receipt.receiptNo }))
            }
            if (saved.length) await this.prisma.$transaction(async (tx) => {
                for (const file of saved) await tx.purchaseTermDossierFile.create({ data: {
                    purchaseOrderId: receipt.purchaseOrderId!, itemNo: 10, fileName: file.originalName, fileUrl: file.url,
                    fileChecksum: file.checksum, mimeType: file.mimeType, sizeBytes: file.sizeBytes, note,
                } })
            })
        } catch (error) {
            await this.files.remove(saved.map((file) => file.url))
            throw error
        }
        return this.listAttachments(id)
    }

    async findById(id: string, db: Prisma.TransactionClient = this.prisma) {
        const receipt = await db.goodsReceipt.findFirst({
            where: {
                id,
                purchaseOrder: {
                    bizType: PurchaseBizType.TERM,
                },
            },
            include: this.receiptInclude,
        })

        if (!receipt) {
            throw new NotFoundException('TERM_GOODS_RECEIPT_NOT_FOUND')
        }

        return this.mapReceipt(receipt)
    }

    async update(id: string, dto: UpdateTermGoodsReceiptDto, actor?: ScopedActor) {
        const current = await this.findById(id)

        if (current.status === GoodsReceiptStatus.VOID) {
            throw new BadRequestException('TERM_GOODS_RECEIPT_ALREADY_VOID')
        }

        const changedNumber = (next: number | undefined, previous: unknown) =>
            next !== undefined && next !== null && Math.abs(Number(next) - Number(previous ?? 0)) > 1e-6
        const actualQuantitiesChanged = changedNumber(dto.tankQty ?? dto.qty, current.tankQty ?? current.qty) || changedNumber(dto.billQty, current.billQty)
        const v15QuantitiesChanged = changedNumber(dto.tankQtyV15, current.tankQtyV15) || changedNumber(dto.billQtyV15, current.billQtyV15)
        const measurementsChanged = actualQuantitiesChanged || v15QuantitiesChanged ||
            changedNumber(dto.temporaryWithdrawQty ?? dto.standardQtyV15, current.temporaryWithdrawQty ?? current.standardQtyV15) ||
            changedNumber(dto.factoryBarrelQty, current.factoryBarrelQty) ||
            changedNumber(dto.billToTankLossQty, current.billToTankLossQty) ||
            changedNumber(dto.billToTankLossQtyV15, current.billToTankLossQtyV15) ||
            (dto.billDate !== undefined && dto.billDate !== current.billDate?.toISOString().slice(0, 10)) ||
            (dto.tankDate !== undefined && dto.tankDate !== current.tankDate?.toISOString().slice(0, 10))
        const warehouseReview = !!current.stockPostedAt && (measurementsChanged || !!dto.adjustmentReason?.trim())
        const refreshRelated = current.status === GoodsReceiptStatus.CONFIRMED && (measurementsChanged || warehouseReview)
        if (warehouseReview && !dto.adjustmentReason?.trim()) throw new BadRequestException({ code: 'RECEIPT_ADJUSTMENT_REASON_REQUIRED', message: 'Nhập lý do điều chỉnh để gửi kho duyệt phần tồn kho.' })
        if (warehouseReview && !actor?.userId) throw new ForbiddenException('RECEIPT_ADJUSTMENT_REQUESTER_REQUIRED')

        // Hải Linh giữ nguyên lượng đã mua; kiểu chuẩn ghi bút chênh lệch kho khi sửa lên bồn.
        let isHaiLinh = false
        if (current.stockPostedAt) {
            const profile = await this.prisma.termPurchaseProfile.findUnique({
                where: { purchaseOrderId: current.purchaseOrderId! },
                select: { pricingMethod: true },
            })
            isHaiLinh = profile?.pricingMethod === 'HAI_LINH'
            const changed = (next: number | undefined, prev: unknown) =>
                next !== undefined && next !== null && Number(next) !== Number(prev ?? 0)
            if (
                changed(dto.temporaryWithdrawQty ?? dto.standardQtyV15, current.temporaryWithdrawQty ?? current.standardQtyV15) ||
                (dto.productId && dto.productId !== current.productId) ||
                (dto.supplierLocationId && dto.supplierLocationId !== current.supplierLocationId) ||
                (dto.receiptDate && dto.receiptDate !== current.receiptDate.toISOString().slice(0, 10))
            ) {
                throw new BadRequestException('TERM_GOODS_RECEIPT_CONFIRMED_INVENTORY_QTY_LOCKED')
            }
        }

        const line = current.purchaseOrderLine

        if (!line) {
            throw new BadRequestException('TERM_PURCHASE_ORDER_LINE_NOT_FOUND')
        }

        const supplierLocationId = dto.supplierLocationId || current.supplierLocationId || line.supplierLocationId

        if (!supplierLocationId) {
            throw new BadRequestException('SUPPLIER_LOCATION_REQUIRED')
        }

        if (line.receivingWarehouseId && supplierLocationId !== line.receivingWarehouseId) {
            throw new BadRequestException('RECEIPT_LOCATION_NOT_MATCH_ORDER_LINE')
        }

        if (dto.productId && dto.productId !== line.productId) {
            throw new BadRequestException('RECEIPT_PRODUCT_NOT_MATCH_ORDER_LINE')
        }

        const termQty = this.buildTermQuantityFields(
            {
                qty: dto.qty ?? this.toNumber(current.qty),
                standardQtyV15: dto.standardQtyV15 ?? this.toNumber(current.standardQtyV15),
                billQty: dto.billQty ?? this.toNumber(current.billQty ?? current.purchaseOrderLine?.orderedQty),
                tankQty: dto.tankQty ?? dto.qty ?? this.toNumber(current.tankQty ?? current.qty),
                temporaryWithdrawQty: dto.temporaryWithdrawQty ?? this.toNumber(current.temporaryWithdrawQty ?? current.standardQtyV15),
                billToTankLossQty: actualQuantitiesChanged ? undefined : dto.billToTankLossQty ?? this.toNumber(current.billToTankLossQty),
                billQtyV15: dto.billQtyV15 ?? this.toNumber(current.billQtyV15),
                tankQtyV15: dto.tankQtyV15 ?? this.toNumber(current.tankQtyV15),
                billToTankLossQtyV15: v15QuantitiesChanged ? undefined : dto.billToTankLossQtyV15 ?? this.toNumber(current.billToTankLossQtyV15),
                billDate: dto.billDate ?? current.billDate?.toISOString().slice(0, 10),
                tankDate: dto.tankDate ?? current.tankDate?.toISOString().slice(0, 10),
                factoryBarrelQty: dto.factoryBarrelQty ?? this.toNumber(current.factoryBarrelQty),
            },
            current.purchaseOrderLine?.orderedQty,
        )

        if (termQty.tankQty <= 0) {
            throw new BadRequestException('TERM_GOODS_RECEIPT_INVALID_QTY')
        }

        // Mua hàng cập nhật số giao nhận/bảng giá ngay; lượng đã vào tồn chỉ kho được duyệt đổi.
        const stockQty = current.stockPostedAt ? undefined : await this.stockActualQty(current.purchaseOrderId!, termQty)
        const receiptLineId = current.lines?.[0]?.id
        if (!receiptLineId) throw new BadRequestException('TERM_GOODS_RECEIPT_LINE_NOT_FOUND')
        const recipients = warehouseReview ? await this.warehouseScope.usersForWarehouse(current.supplierLocationId!, [PERMISSIONS.operations.warehouseManage]) : []

        await this.prisma.$transaction(async (tx) => {
            if (refreshRelated) {
                if (!dto.relatedUpdatesConfirmed) {
                    throw new BadRequestException({ code: 'RECEIPT_RELATED_UPDATES_CONFIRMATION_REQUIRED', message: 'Thay đổi số liệu giao nhận sẽ tính lại hao hụt và các bảng tính giá liên quan. Vui lòng xác nhận cảnh báo trước khi lưu.' })
                }
            }
            const warehouse = await tx.warehouse.findUnique({
                where: { id: supplierLocationId },
                select: { legalEntity: { select: { partyId: true } } },
            })
            if (!warehouse) throw new BadRequestException('SUPPLIER_LOCATION_NOT_FOUND')

            await tx.goodsReceipt.update({
                where: { id, version: current.version },
                data: {
                    warehouseId: supplierLocationId,
                    receiptDate: dto.receiptDate !== undefined ? this.toDateOnly(dto.receiptDate) : undefined,
                    receiptDocumentTemplate:
                        dto.receiptDocumentTemplate !== undefined
                            ? this.normalizeReceiptTemplate(dto.receiptDocumentTemplate)
                            : undefined,
                    vehicleId: dto.vehicleId !== undefined ? dto.vehicleId : undefined,
                    driverId: dto.driverId !== undefined ? dto.driverId : undefined,
                    shippingFee:
                        dto.shippingFee !== undefined
                            ? dto.shippingFee === null
                                ? null
                                : new Prisma.Decimal(dto.shippingFee)
                            : undefined,
                    note: dto.note !== undefined ? dto.note?.trim() || null : undefined,
                    version: { increment: 1 },
                },
            })
            if (warehouseReview) {
                const pending = await tx.receiptAdjustmentRequest.findMany({ where: { goodsReceiptId: id, status: 'PENDING' }, select: { id: true } })
                await tx.receiptAdjustmentRequest.updateMany({ where: { goodsReceiptId: id, status: 'PENDING' }, data: { status: 'SUPERSEDED', reviewedAt: new Date(), reviewNote: 'Mua hàng đã gửi số liệu mới thay thế.' } })
                if (pending.length) await this.notificationOutbox.resolveWorkItems(pending.map((request) => ({ sourceType: 'RECEIPT_ADJUSTMENT', sourceId: request.id, actions: ['CONFIRM_PURCHASE_RECEIPT'], sourceVersion: 2 })), tx)
                const proposal = {
                    ...termQty,
                    billDate: termQty.billDate?.toISOString().slice(0, 10) ?? null,
                    tankDate: termQty.tankDate?.toISOString().slice(0, 10) ?? null,
                    stockActualQty: isHaiLinh ? Number(current.qty) : termQty.tankQty,
                }
                const request = await tx.receiptAdjustmentRequest.create({ data: {
                    goodsReceiptId: id, receiptVersion: current.version + 1, reason: dto.adjustmentReason!.trim(), requestedById: actor!.userId!,
                    beforeSnapshot: this.adjustmentSnapshot(current), proposedSnapshot: proposal,
                } })
                await this.notificationOutbox.emit({ eventType: PURCHASE_NOTIFICATION_EVENTS.RECEIPT_ADJUSTMENT_REQUESTED,
                    aggregateType: 'RECEIPT_ADJUSTMENT', aggregateId: request.id, dedupeKey: `receipt-adjustment:${request.id}:requested`,
                    payload: { entityType: 'PURCHASE_RECEIPT', entityId: id, workItemSourceType: 'RECEIPT_ADJUSTMENT', workItemSourceId: request.id,
                        receiptNo: current.receiptNo, orderNo: current.purchaseOrder?.orderNo ?? '', purchaseOrderId: current.purchaseOrderId,
                        warehouseCode: current.warehouse?.name ?? '', reason: dto.adjustmentReason!.trim(),
                        previousQty: Number(current.qty), proposedQty: proposal.stockActualQty, actionRequired: true, sourceVersion: 1,
                        recipientUserIds: recipients,
                    },
                }, tx)
            }
            await tx.goodsReceiptLine.update({
                where: { id: receiptLineId },
                data: {
                    productId: line.productId,
                    ownerPartyId: warehouse.legalEntity.partyId,
                    actualQty: stockQty === undefined ? undefined : new Prisma.Decimal(stockQty),
                    v15Qty: current.stockPostedAt ? undefined : new Prisma.Decimal(termQty.temporaryWithdrawQty),
                    temperatureC:
                        dto.tempC !== undefined
                            ? dto.tempC === null
                                ? null
                                : new Prisma.Decimal(dto.tempC)
                            : undefined,
                    density:
                        dto.density !== undefined
                            ? dto.density === null
                                ? null
                                : new Prisma.Decimal(dto.density)
                            : undefined,
                    billQty: new Prisma.Decimal(termQty.billQty),
                    tankQty: new Prisma.Decimal(termQty.tankQty),
                    temporaryWithdrawQty: new Prisma.Decimal(termQty.temporaryWithdrawQty),
                    billToTankLossQty: new Prisma.Decimal(termQty.billToTankLossQty),
                    billQtyV15: this.decimalOrNull(termQty.billQtyV15),
                    tankQtyV15: this.decimalOrNull(termQty.tankQtyV15),
                    billToTankLossQtyV15: this.decimalOrNull(termQty.billToTankLossQtyV15),
                    billDate: termQty.billDate,
                    tankDate: termQty.tankDate,
                    factoryBarrelQty: this.decimalOrNull(termQty.factoryBarrelQty),
                },
            })
            if (refreshRelated) {
                await this.pricing.refreshBossSheetPlatts(current.purchaseOrderId!, { tx, refreshQuantities: true })
                await this.haiLinh.refreshReceiptDependencies(tx, current.purchaseOrderId!, id, {
                    tankQty: Number(current.tankQty ?? current.qty),
                    receivedV15: this.toNumber(current.tankQtyV15 ?? current.standardQtyV15) ?? null,
                })
                await this.pricing.refreshStandardReceiptPricing(tx, current.purchaseOrderId!, id, current.version + 1)
            }
        }, { timeout: 60_000 })

        return this.findById(id)
    }

    private adjustmentSnapshot(receipt: any): Prisma.InputJsonObject {
        const numeric = ['qty', 'standardQtyV15', 'billQty', 'tankQty', 'temporaryWithdrawQty', 'billToTankLossQty', 'billQtyV15', 'tankQtyV15', 'billToTankLossQtyV15', 'factoryBarrelQty']
        const data: Record<string, string | number | null> = {}
        for (const key of numeric) data[key] = receipt[key] == null ? null : Number(receipt[key])
        data.billDate = receipt.billDate?.toISOString().slice(0, 10) ?? null
        data.tankDate = receipt.tankDate?.toISOString().slice(0, 10) ?? null
        return data
    }

    async receiptAdjustmentHistory(id: string) {
        await this.findById(id)
        return this.prisma.receiptAdjustmentRequest.findMany({ where: { goodsReceiptId: id }, orderBy: { createdAt: 'desc' }, take: 50 })
    }

    async resubmitAdjustment(id: string, reason: string, actor: ScopedActor) {
        if (!reason?.trim()) throw new BadRequestException('RECEIPT_ADJUSTMENT_REASON_REQUIRED')
        const receipt = await this.findById(id)
        if (!receipt.stockPostedAt) throw new BadRequestException('RECEIPT_NOT_STOCKED')
        return this.update(id, { tankQty: Number(receipt.tankQty ?? receipt.qty), relatedUpdatesConfirmed: true, adjustmentReason: reason }, actor)
    }

    async listWarehouseAdjustments(actor: ScopedActor, page = 1, limit = 20) {
        page = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1
        limit = Number.isFinite(limit) ? Math.min(50, Math.max(1, Math.floor(limit))) : 20
        const warehouses = this.warehouseScope.allowedWarehouseIds(actor)
        const where: Prisma.ReceiptAdjustmentRequestWhereInput = { status: 'PENDING', receipt: { purchaseOrder: { bizType: PurchaseBizType.TERM }, ...(warehouses === null ? {} : { warehouseId: { in: warehouses } }) } }
        const [items, total] = await Promise.all([
            this.prisma.receiptAdjustmentRequest.findMany({ where, orderBy: { createdAt: 'asc' }, skip: (page - 1) * limit, take: limit,
                include: { receipt: { select: { id: true, receiptNo: true, warehouse: { select: { name: true, code: true } }, purchaseOrder: { select: { id: true, orderNo: true } } } } },
            }),
            this.prisma.receiptAdjustmentRequest.count({ where }),
        ])
        const users = items.length ? await this.prisma.user.findMany({ where: { id: { in: [...new Set(items.map((request) => request.requestedById))] } }, select: { id: true, name: true, username: true } }) : []
        const names = new Map(users.map((user) => [user.id, user.name ?? user.username]))
        return { items: items.map((item) => ({ ...item, requestedByName: names.get(item.requestedById) ?? '' })), total, page, limit }
    }

    async reviewAdjustment(requestId: string, dto: ReviewReceiptAdjustmentDto, actor: ScopedActor) {
        if (!actor.userId || (!actor.permissions?.includes(PERMISSIONS.operations.warehouseManage) && !actor.permissions?.includes('system.rbac.admin'))) throw new ForbiddenException('WAREHOUSE_APPROVAL_PERMISSION_REQUIRED')
        if (dto.decision === 'REJECT' && !dto.note?.trim()) throw new BadRequestException({ code: 'RECEIPT_ADJUSTMENT_REJECTION_REASON_REQUIRED', message: 'Nhập lý do từ chối để mua hàng biết và xử lý tiếp.' })
        const initial = await this.prisma.receiptAdjustmentRequest.findUnique({ where: { id: requestId }, include: { receipt: { select: { warehouseId: true } } } })
        if (!initial) throw new NotFoundException('RECEIPT_ADJUSTMENT_NOT_FOUND')
        this.warehouseScope.assertCanAct(actor, initial.receipt.warehouseId)
        return this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT "id" FROM "GoodsReceipt" WHERE "id" = ${initial.goodsReceiptId}::uuid FOR UPDATE`
            const request = await tx.receiptAdjustmentRequest.findUniqueOrThrow({ where: { id: requestId } })
            if (request.status !== 'PENDING') throw new ConflictException({ code: 'RECEIPT_ADJUSTMENT_ALREADY_REVIEWED', message: 'Yêu cầu đã được xử lý hoặc thay thế. Tải lại danh sách.' })
            const receipt = await this.findById(request.goodsReceiptId, tx)
            if (receipt.status !== GoodsReceiptStatus.CONFIRMED || !receipt.stockPostedAt) throw new ConflictException('RECEIPT_ADJUSTMENT_SOURCE_CHANGED')
            this.warehouseScope.assertCanAct(actor, receipt.supplierLocationId!)
            const before = request.beforeSnapshot as Record<string, any>
            const proposal = request.proposedSnapshot as Record<string, any>
            if (dto.decision === 'APPROVE') {
                const live = this.adjustmentSnapshot(receipt)
                const keys = ['billQty', 'tankQty', 'temporaryWithdrawQty', 'billToTankLossQty', 'billQtyV15', 'tankQtyV15', 'billToTankLossQtyV15', 'factoryBarrelQty', 'billDate', 'tankDate']
                const changed = keys.some((key) => {
                    if (proposal[key] == null && live[key] == null) return false
                    return typeof proposal[key] === 'number' ? Math.abs(Number(proposal[key]) - Number(live[key])) > 1e-6 : proposal[key] !== live[key]
                })
                if (changed || !new Prisma.Decimal(receipt.qty).equals(before.qty)) throw new ConflictException({ code: 'RECEIPT_ADJUSTMENT_STALE', message: 'Số liệu đã thay đổi sau khi gửi yêu cầu. Mua hàng cần gửi lại để kho duyệt đúng số mới.' })
            }
            const status = dto.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED'
            const result = await tx.receiptAdjustmentRequest.update({ where: { id: requestId }, data: { status, reviewedById: actor.userId, reviewedAt: new Date(), reviewNote: dto.note?.trim() || null } })
            if (status === 'APPROVED') {
                const target = Number(proposal.stockActualQty)
                if (!Number.isFinite(target) || target <= 0) throw new BadRequestException('RECEIPT_ADJUSTMENT_INVALID_STOCK_QTY')
                await tx.goodsReceipt.update({ where: { id: receipt.id, version: receipt.version }, data: { version: { increment: 1 } } })
                if (!new Prisma.Decimal(receipt.qty).equals(target)) await this.receiptPosting.correctReceiptActualQty(tx, { goodsReceiptId: receipt.id, actualQty: target, revision: receipt.version + 1 })
                await this.pricing.refreshStandardReceiptPricing(tx, receipt.purchaseOrderId!, receipt.id, receipt.version + 1)
                await this.haiLinh.refreshReceiptDependencies(tx, receipt.purchaseOrderId!, receipt.id, { tankQty: Number(receipt.tankQty ?? receipt.qty), receivedV15: this.toNumber(receipt.tankQtyV15 ?? receipt.standardQtyV15) ?? null })
            }
            const event = status === 'APPROVED' ? PURCHASE_NOTIFICATION_EVENTS.RECEIPT_ADJUSTMENT_APPROVED : PURCHASE_NOTIFICATION_EVENTS.RECEIPT_ADJUSTMENT_REJECTED
            await this.notificationOutbox.emit({ eventType: event, aggregateType: 'RECEIPT_ADJUSTMENT', aggregateId: requestId, dedupeKey: `receipt-adjustment:${requestId}:${status}`,
                payload: { entityType: 'PURCHASE_ORDER', entityId: receipt.purchaseOrderId!, workItemSourceType: 'RECEIPT_ADJUSTMENT', workItemSourceId: requestId,
                    receiptNo: receipt.receiptNo, orderNo: receipt.purchaseOrder?.orderNo ?? '', purchaseOrderId: receipt.purchaseOrderId!,
                    reviewNote: dto.note?.trim() || '', recipientUserIds: [request.requestedById], resolvedActions: ['CONFIRM_PURCHASE_RECEIPT'], sourceVersion: 2,
                },
            }, tx)
            return result
        }, { timeout: 60_000 })
    }

    async confirm(id: string) {
        const current = await this.findById(id)

        if (current.status !== GoodsReceiptStatus.DRAFT) {
            throw new BadRequestException('TERM_GOODS_RECEIPT_NOT_IN_DRAFT')
        }

        if (!current.purchaseOrderId || !current.purchaseOrderLineId) {
            throw new BadRequestException('TERM_GOODS_RECEIPT_ORDER_LINK_REQUIRED')
        }

        if (Number(current.qty) <= 0) {
            throw new BadRequestException('TERM_GOODS_RECEIPT_INVALID_QTY')
        }

        await this.prisma.$transaction(async (tx) => {
            await tx.goodsReceipt.update({
                where: { id },
                data: {
                    status: GoodsReceiptStatus.CONFIRMED,
                },
            })

            const order = await tx.purchaseOrder.findUnique({
                where: {
                    id: current.purchaseOrderId!,
                },
            })

            if (!order || order.bizType !== PurchaseBizType.TERM) {
                throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
            }

            if (order.status === PurchaseOrderStatus.APPROVED) {
                await tx.purchaseOrder.update({
                    where: {
                        id: order.id,
                    },
                    data: {
                        status: PurchaseOrderStatus.IN_PROGRESS,
                    },
                })
            }
            // Giao nhận xong chưa vào tồn: mua hàng bấm "Yêu cầu nhập kho", kho xác nhận nhập
            // ở hàng chờ Nhập kho (GoodsReceiptsService.confirm) thì hàng mới vào tồn.
        })

        await this.syncBossSheet(current.purchaseOrderId)
        return this.findById(id)
    }

    /** Phiếu giao nhận xong: gửi sang hàng chờ Nhập kho và báo kho/vận hành. Bấm lại = nhắc lại. */
    async requestStockIn(id: string) {
        const current = await this.findById(id)

        if (current.status !== GoodsReceiptStatus.CONFIRMED) {
            throw new BadRequestException({ code: 'TERM_GOODS_RECEIPT_NOT_DELIVERED', message: 'Phiếu chưa xác nhận giao nhận.' })
        }
        if (current.stockPostedAt) {
            throw new BadRequestException({ code: 'TERM_GOODS_RECEIPT_ALREADY_STOCKED', message: 'Kho đã nhập phiếu này.' })
        }

        const requestedAt = new Date()
        await this.prisma.$transaction(async (tx) => {
            await tx.goodsReceipt.update({ where: { id }, data: { stockInRequestedAt: requestedAt } })
            const event = PURCHASE_NOTIFICATION_EVENTS.RECEIPT_REQUESTED
            await this.notificationOutbox.emit(
                {
                    eventType: event,
                    aggregateType: 'PURCHASE_RECEIPT',
                    aggregateId: id,
                    dedupeKey: `${event}:${id}:${requestedAt.getTime()}`,
                    payload: {
                        entityType: 'PURCHASE_RECEIPT',
                        entityId: id,
                        workItemSourceType: 'PURCHASE_RECEIPT',
                        workItemSourceId: id,
                        orderNo: current.purchaseOrder?.orderNo ?? '',
                        receiptNo: current.receiptNo,
                        warehouseCode: current.warehouse?.code || current.warehouse?.name || '',
                        actionRequired: true,
                        recipientPermissionCodes: ['operations.warehouse.manage'],
                    },
                },
                tx,
            )
        })

        return this.findById(id)
    }

    async void(id: string) {
        const current = await this.findById(id)

        if (current.status === GoodsReceiptStatus.VOID) {
            throw new BadRequestException('TERM_GOODS_RECEIPT_ALREADY_VOID')
        }

        const usedInPostedRun = await this.isUsedInPostedPricing(id)

        if (usedInPostedRun) {
            throw new BadRequestException('RECEIPT_USED_IN_POSTED_PRICING_CANNOT_VOID')
        }

        await this.prisma.$transaction(async (tx) => {
            await tx.goodsReceipt.update({
                where: { id },
                data: {
                    status: GoodsReceiptStatus.VOID,
                },
            })
            const pending = await tx.receiptAdjustmentRequest.findMany({ where: { goodsReceiptId: id, status: 'PENDING' }, select: { id: true } })
            if (pending.length) {
                await tx.receiptAdjustmentRequest.updateMany({ where: { goodsReceiptId: id, status: 'PENDING' }, data: { status: 'SUPERSEDED', reviewedAt: new Date(), reviewNote: 'Phiếu giao nhận đã hủy.' } })
                await this.notificationOutbox.resolveWorkItems(pending.map((request) => ({ sourceType: 'RECEIPT_ADJUSTMENT', sourceId: request.id, actions: ['CONFIRM_PURCHASE_RECEIPT'], sourceVersion: 2 })), tx)
            }

            // Chỉ phiếu kho đã nhập mới có tồn để đảo.
            if (current.stockPostedAt && current.purchaseOrderLineId) {
                await this.decreasePendingInventory(tx, {
                    supplierLocationId: current.supplierLocationId,
                    productId: current.productId,
                    qty: current.qty,
                    sourceId: current.id,
                    occurredAt: new Date(),
                    note: `TERM receipt void: ${current.receiptNo}`,
                })
            }
        })

        if (current.status === GoodsReceiptStatus.CONFIRMED) await this.syncBossSheet(current.purchaseOrderId)
        return this.findById(id)
    }

    private async isUsedInPostedPricing(goodsReceiptId: string) {
        return this.prisma.purchasePricingRunReceipt.findFirst({
            where: {
                goodsReceiptId,
                run: {
                    status: PricingRunStatus.POSTED,
                },
            },
            select: {
                runId: true,
            },
        })
    }

    private async decreasePendingInventory(
        tx: Prisma.TransactionClient,
        args: {
            supplierLocationId: string
            productId: string
            qty: Prisma.Decimal
            sourceId: string
            occurredAt: Date
            note?: string
        },
    ) {
        await this.receiptPosting.reverseReceipt(tx, {
            goodsReceiptId: args.sourceId,
            effectiveAt: args.occurredAt,
        })
    }
}
