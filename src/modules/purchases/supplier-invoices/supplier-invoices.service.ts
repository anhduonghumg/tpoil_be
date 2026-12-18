import { assertSourceCurrent } from '../input-invoices/input-source'
import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common'
import { SalesOrderWorkflowService } from 'src/modules/sales/sales-order-workflow.service'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { GoodsReceiptPostingService } from '../../inventory/goods-receipt-posting.service'
import { BackgroundJobsService } from 'src/modules/background-jobs/background-jobs.service'
import { JobArtifactsService } from 'src/modules/job-artifacts/job-artifacts.service'
import { GoogleDriveService } from 'src/infra/google-drive/google-drive.service'
import {
    BackgroundJobType,
    PartyRoleType,
    PayableEntryType,
    PayableOpenItemStatus,
    Prisma,
    SupplierInvoiceStatus,
    WarehousePartyRole,
} from '@prisma/client'
import * as crypto from 'node:crypto'
import { ARTIFACT_PDF_INPUT, ARTIFACT_PDF_PREVIEW, QB_SUPPLIER_INVOICE } from './jobs/supplier-invoice-queues'
import { CreateSupplierInvoiceDto, UpdateSupplierInvoiceDto } from './dto/supplier-invoice.dto'
import PdfParse from 'pdf-parse'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { PURCHASE_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { AccountingInventoryService } from '../../inventory/accounting-inventory.service'
import { applyOrderPrepayments, PREPAY_KEY_PREFIX } from '../commercial-payments/order-prepayments'

@Injectable()
export class SupplierInvoicesService {
    private readonly FAST_PATH_MAX_SIZE = 2 * 1024 * 1024 // 2MB

    constructor(
        private readonly prisma: PrismaService,
        private readonly receiptPosting: GoodsReceiptPostingService,
        private readonly bgJobs: BackgroundJobsService,
        private readonly artifacts: JobArtifactsService,
        private readonly drive: GoogleDriveService,
        private readonly notificationOutbox: NotificationOutboxService,
        private readonly accountingInventory: AccountingInventoryService,
        @Optional() private readonly salesOrderWorkflow?: SalesOrderWorkflowService,
    ) {}

    private async findExistingFileByChecksum(checksum: string) {
        return this.prisma.jobArtifact.findFirst({
            where: {
                kind: ARTIFACT_PDF_INPUT,
                checksum,
            },
            orderBy: { createdAt: 'desc' },
            select: {
                id: true,
                fileUrl: true,
                checksum: true,
                content: true,
            },
        })
    }

    private async parsePdfBuffer(buffer: Buffer) {
        const pdf = await PdfParse(buffer)
        const text = pdf.text || ''
        return this.parsePVOIL(text)
    }

    private parsePVOIL(text: string) {
        const normalizeMoney = (raw?: string | null): number | null => {
            if (!raw) return null
            const cleaned = raw.replace(/\./g, '').replace(',', '.').trim()
            const n = Number(cleaned)
            return Number.isFinite(n) ? n : null
        }

        const invoiceNo = text.match(/Số\s*\(No\.\)\s*:\s*([0-9]+)/i)?.[1]?.trim() ?? text.match(/Số\s*\(No\.\)\.?\s*:\s*([0-9]+)/i)?.[1]?.trim() ?? null

        const invoiceSymbol = text.match(/Ký hiệu\s*:\s*([A-Z0-9]+)/i)?.[1]?.trim() ?? null

        const dateMatch = text.match(/Ngày.*?(\d{1,2})\s+tháng.*?(\d{1,2})\s+năm.*?(\d{4})/is) ?? text.match(/Ngày.*?(\d{2}).*?(\d{2}).*?(\d{4})/is)

        const invoiceDate = dateMatch ? `${dateMatch[3]}-${String(dateMatch[2]).padStart(2, '0')}-${String(dateMatch[1]).padStart(2, '0')}` : null

        const subTotal = normalizeMoney(text.match(/Cộng tiền hàng.*?:\s*([\d\.,]+)/i)?.[1] ?? null)

        const vatAmount = normalizeMoney(text.match(/Tiền thuế GTGT.*?:\s*([\d\.,]+)/i)?.[1] ?? null)

        const totalAmount = normalizeMoney(text.match(/Tổng cộng tiền thanh toán.*?:\s*([\d\.,]+)/i)?.[1] ?? null)

        return {
            invoiceNo,
            invoiceSymbol,
            invoiceDate,
            subTotal,
            vatAmount,
            totalAmount,
        }
    }

    async importPdf(args: { supplierCustomerId: string; purchaseOrderId?: string; file: Express.Multer.File }) {
        if (!args.file?.buffer?.length) {
            throw new BadRequestException('File is required')
        }

        const supplier = await this.prisma.party.findUnique({
            where: { id: args.supplierCustomerId },
            select: { id: true, name: true, roles: { where: { role: PartyRoleType.SUPPLIER, validTo: null }, select: { id: true } } },
        })
        if (!supplier) throw new BadRequestException('SUPPLIER_NOT_FOUND')
        if (!supplier.roles.length) throw new BadRequestException('NOT_SUPPLIER')

        const checksum = crypto.createHash('sha256').update(args.file.buffer).digest('hex')
        const existing = await this.findExistingFileByChecksum(checksum)

        const canFastPath = args.file.size <= this.FAST_PATH_MAX_SIZE

        if (canFastPath) {
            try {
                let sourceFileId: string | null = null
                let sourceFileUrl: string | null = null
                let sourceFileName: string | null = null

                if (existing?.content && typeof existing.content === 'object') {
                    const c = existing.content as any
                    sourceFileId = c.fileId ?? null
                    sourceFileUrl = existing.fileUrl ?? c.fileUrl ?? null
                    sourceFileName = c.fileName ?? null
                } else {
                    const uploaded = await this.drive.uploadPdf({
                        buffer: args.file.buffer,
                        fileName: args.file.originalname,
                    })
                    sourceFileId = uploaded.fileId
                    sourceFileUrl = uploaded.webViewLink ?? null
                    sourceFileName = uploaded.fileName
                }

                const extracted = await this.parsePdfBuffer(args.file.buffer)

                if (!existing) {
                    const run = await this.bgJobs.createRun({
                        type: BackgroundJobType.SUPPLIER_INVOICE_IMPORT_PDF,
                        name: 'Import Supplier Invoice PDF (sync)',
                        payload: {
                            supplierCustomerId: args.supplierCustomerId,
                            purchaseOrderId: args.purchaseOrderId ?? null,
                            checksum,
                            mode: 'sync',
                        },
                    })

                    await this.artifacts.upsertArtifact({
                        runId: run.id,
                        kind: ARTIFACT_PDF_INPUT,
                        checksum,
                        fileUrl: sourceFileUrl ?? '',
                        content: {
                            supplierCustomerId: args.supplierCustomerId,
                            purchaseOrderId: args.purchaseOrderId ?? null,
                            supplierName: supplier.name,
                            fileId: sourceFileId,
                            fileName: sourceFileName,
                            fileUrl: sourceFileUrl,
                        },
                    })
                }

                return {
                    mode: 'sync',
                    status: 'SUCCESS',
                    sourceFileId,
                    sourceFileUrl,
                    sourceFileName,
                    sourceFileChecksum: checksum,
                    extracted,
                    warnings: existing ? ['File đã tồn tại, dùng lại file cũ'] : [],
                }
            } catch {
                // fallback async
            }
        }

        const run = await this.bgJobs.createRun({
            type: BackgroundJobType.SUPPLIER_INVOICE_IMPORT_PDF,
            name: 'Import Supplier Invoice PDF',
            payload: {
                supplierCustomerId: args.supplierCustomerId,
                purchaseOrderId: args.purchaseOrderId ?? null,
                checksum,
                mode: 'async',
            },
        })

        await this.artifacts.upsertArtifact({
            runId: run.id,
            kind: ARTIFACT_PDF_INPUT,
            checksum,
            content: {
                supplierCustomerId: args.supplierCustomerId,
                purchaseOrderId: args.purchaseOrderId ?? null,
                supplierName: supplier.name,
                fileName: args.file.originalname,
                bufferBase64: args.file.buffer.toString('base64'),
            },
        })

        await this.bgJobs.enqueueRun({
            type: BackgroundJobType.SUPPLIER_INVOICE_IMPORT_PDF,
            queueName: QB_SUPPLIER_INVOICE,
            runId: run.id,
            profile: 'pdf_parse',
        })

        return {
            mode: 'async',
            status: 'QUEUED',
            runId: run.id,
            warnings: ['File đang được xử lý nền'],
        }
    }

    async getImportPdfResult(runId: string) {
        const run = await this.prisma.backgroundJobRun.findUnique({
            where: { id: runId },
            select: { id: true, status: true, error: true, metrics: true },
        })
        if (!run) throw new BadRequestException('RUN_NOT_FOUND')

        const preview = await this.artifacts.getArtifact(runId, ARTIFACT_PDF_PREVIEW)

        const content = (preview?.content ?? {}) as any

        return {
            mode: 'async',
            status: run.status,
            runId,
            sourceFileId: content.sourceFileId ?? null,
            sourceFileUrl: content.sourceFileUrl ?? null,
            sourceFileName: content.sourceFileName ?? null,
            sourceFileChecksum: content.sourceFileChecksum ?? null,
            extracted: content.extracted ?? null,
            warnings: content.warnings ?? [],
            error: run.error ?? null,
            metrics: run.metrics ?? null,
        }
    }

    async handleWorkerJob(runId: string) {
        await this.bgJobs.markProcessing(runId)

        try {
            const input = await this.artifacts.getArtifact(runId, ARTIFACT_PDF_INPUT)
            if (!input?.content) throw new Error('Missing PDF input artifact')

            const c = input.content as any
            const checksum = input.checksum ?? undefined
            const bufferBase64 = c.bufferBase64 as string | undefined
            const fileName = c.fileName as string | undefined

            if (!bufferBase64) throw new Error('Missing file buffer')

            const buffer = Buffer.from(bufferBase64, 'base64')
            const existing = checksum ? await this.findExistingFileByChecksum(checksum) : null

            let sourceFileId: string | null = null
            let sourceFileUrl: string | null = null
            let sourceFileName: string | null = null

            if (existing?.content && typeof existing.content === 'object') {
                const ec = existing.content as any
                sourceFileId = ec.fileId ?? null
                sourceFileUrl = existing.fileUrl ?? ec.fileUrl ?? null
                sourceFileName = ec.fileName ?? null
            } else {
                const uploaded = await this.drive.uploadPdf({
                    buffer,
                    fileName: fileName ?? 'supplier-invoice.pdf',
                })
                sourceFileId = uploaded.fileId
                sourceFileUrl = uploaded.webViewLink ?? null
                sourceFileName = uploaded.fileName

                await this.artifacts.upsertArtifact({
                    runId,
                    kind: ARTIFACT_PDF_INPUT,
                    checksum,
                    fileUrl: sourceFileUrl ?? '',
                    content: {
                        supplierCustomerId: c.supplierCustomerId ?? null,
                        purchaseOrderId: c.purchaseOrderId ?? null,
                        supplierName: c.supplierName ?? null,
                        fileId: sourceFileId,
                        fileName: sourceFileName,
                        fileUrl: sourceFileUrl,
                    },
                })
            }

            const extracted = await this.parsePdfBuffer(buffer)

            await this.artifacts.upsertArtifact({
                runId,
                kind: ARTIFACT_PDF_PREVIEW,
                checksum,
                fileUrl: sourceFileUrl ?? '',
                content: {
                    sourceFileId,
                    sourceFileUrl,
                    sourceFileName,
                    sourceFileChecksum: checksum ?? null,
                    extracted,
                    warnings: existing ? ['File đã tồn tại, dùng lại file cũ'] : [],
                },
            })

            await this.bgJobs.markSuccess(runId, { imported: true })
            return { ok: true }
        } catch (err) {
            await this.bgJobs.markFailed(runId, err)
            return { ok: false }
        }
    }

    private normalizeTaxRate(value?: number) {
        if (value == null) return new Prisma.Decimal(0)
        const rate = new Prisma.Decimal(value)
        return rate.greaterThan(1) ? rate.div(100) : rate
    }

    async create(dto: CreateSupplierInvoiceDto) {
        const invoice = await this.prisma.$transaction(tx => this.createInTransaction(tx, dto, false))
        return this.detail(invoice.id)
    }

    async createInTransaction(tx: Prisma.TransactionClient, dto: CreateSupplierInvoiceDto, fromMisa: boolean) {
        const supplier = await tx.party.findUnique({
            where: { id: dto.supplierCustomerId },
            select: {
                id: true,
                roles: { where: { role: PartyRoleType.SUPPLIER, validTo: null }, select: { id: true } },
            },
        })
        if (!supplier) throw new BadRequestException('SUPPLIER_NOT_FOUND')
        if (!supplier.roles.length) throw new BadRequestException('NOT_SUPPLIER')

        const { preparedLines, legalEntityId, totalAmount } = await this.prepareLines(tx, {
            supplierCustomerId: dto.supplierCustomerId,
            purchaseOrderId: dto.purchaseOrderId ?? null,
            lines: dto.lines,
        })
        await this.assertNotDuplicate(tx, {
            legalEntityId,
            supplierCustomerId: dto.supplierCustomerId,
            invoiceNo: dto.invoiceNo,
            invoiceSymbol: dto.invoiceSymbol,
        })

        const invoice = await tx.supplierInvoice.create({
            data: {
                legalEntityId,
                supplierCustomerId: dto.supplierCustomerId,
                purchaseOrderId: dto.purchaseOrderId ?? null,
                invoiceNo: dto.invoiceNo.trim(),
                invoiceSymbol: dto.invoiceSymbol?.trim() || '',
                invoiceTemplate: dto.invoiceTemplate?.trim() || null,
                invoiceDate: new Date(dto.invoiceDate),
                totalAmount,
                note: dto.note?.trim() || null,
                sourceFileId: dto.sourceFileId ?? null,
                sourceFileUrl: dto.sourceFileUrl ?? null,
                sourceFileName: dto.sourceFileName ?? null,
                sourceFileChecksum: dto.sourceFileChecksum ?? null,
                lines: { create: preparedLines },
            },
            include: { lines: true },
        })
        // Imported MISA drafts allocate inventory only on explicit posting.
        if (!fromMisa) await this.postCommercialLotInvoice(tx, invoice)
        return invoice
    }

    /**
     * Kiểm tra và tính các dòng hóa đơn. Đơn giá lưu là giá gốc; chiết khấu / đơn vị trừ thẳng vào
     * thành tiền (netAmount), thuế tính trên thành tiền sau chiết khấu. Tổng hóa đơn làm tròn đồng.
     */
    private async prepareLines(
        tx: Prisma.TransactionClient,
        args: { supplierCustomerId: string; purchaseOrderId: string | null; lines: CreateSupplierInvoiceDto['lines'] },
    ) {
        const purchaseOrder = args.purchaseOrderId
            ? await tx.purchaseOrder.findUnique({
                  where: { id: args.purchaseOrderId },
                  select: { supplierCustomerId: true, orderType: true, legalEntityId: true },
              })
            : null
        if (args.purchaseOrderId) {
            if (!purchaseOrder) throw new BadRequestException('PURCHASE_ORDER_NOT_FOUND')
            if (purchaseOrder.supplierCustomerId !== args.supplierCustomerId) {
                throw new BadRequestException('PO_SUPPLIER_MISMATCH')
            }
        }

        const preparedLines: Prisma.SupplierInvoiceLineCreateWithoutInvoiceInput[] = []
        let legalEntityId: string | null = null
        let totalAmount = new Prisma.Decimal(0)

        for (const [index, input] of args.lines.entries()) {
            const purchaseOrderLine = args.purchaseOrderId
                ? await this.resolveInvoicePurchaseOrderLine(tx, {
                      purchaseOrderId: args.purchaseOrderId,
                      purchaseOrderLineId: input.purchaseOrderLineId,
                      productId: input.productId,
                      supplierLocationId: input.supplierLocationId,
                  })
                : null

            const warehouse = input.supplierLocationId
                ? await tx.warehouse.findUnique({
                      where: { id: input.supplierLocationId },
                      select: {
                          legalEntityId: true,
                          areaId: true,
                          parties: {
                              where: {
                                  partyId: args.supplierCustomerId,
                                  role: WarehousePartyRole.OPERATOR,
                                  validTo: null,
                              },
                              select: { id: true },
                          },
                      },
                  })
                : null
            let lineLegalEntityId: string
            if (input.supplierLocationId) {
                if (!warehouse) throw new BadRequestException('INVOICE_LINE_LOCATION_NOT_FOUND')
                if (!warehouse.parties.length) {
                    throw new BadRequestException('INVOICE_LINE_LOCATION_NOT_BELONG_SUPPLIER')
                }
                if (purchaseOrderLine?.plannedReceivingAreaId && warehouse.areaId !== purchaseOrderLine.plannedReceivingAreaId) {
                    throw new BadRequestException('INVOICE_LINE_LOCATION_MISMATCH')
                }
                lineLegalEntityId = warehouse.legalEntityId
            } else if (
                purchaseOrder?.orderType === 'LOT' &&
                purchaseOrderLine?.plannedReceivingAreaId &&
                !purchaseOrderLine.receivingWarehouseId &&
                !input.goodsReceiptId
            ) {
                // The PO already validated this area and its legal entity when it was created.
                lineLegalEntityId = purchaseOrder.legalEntityId
            } else {
                throw new BadRequestException({
                    code: 'INVOICE_LINE_LOCATION_REQUIRED',
                    message: 'Dòng hóa đơn phải có kho hoặc khu vực nhận hàng của đơn mua lô.',
                })
            }
            if (
                (legalEntityId && legalEntityId !== lineLegalEntityId) ||
                (purchaseOrder && purchaseOrder.legalEntityId !== lineLegalEntityId)
            ) {
                throw new BadRequestException('INVOICE_LINES_MUST_BELONG_TO_ONE_LEGAL_ENTITY')
            }
            legalEntityId = lineLegalEntityId

            let receiptLineId: string | null = null
            if (input.goodsReceiptId) {
                const receiptLine = await tx.goodsReceiptLine.findFirst({
                    where: { goodsReceiptId: input.goodsReceiptId, productId: input.productId },
                    include: { goodsReceipt: true },
                })
                if (!receiptLine) throw new BadRequestException('INVOICE_LINE_GR_NOT_FOUND')
                if (receiptLine.goodsReceipt.status !== 'CONFIRMED') {
                    throw new BadRequestException('INVOICE_LINE_GR_NOT_CONFIRMED')
                }
                if (receiptLine.goodsReceipt.supplierCustomerId !== args.supplierCustomerId) {
                    throw new BadRequestException('INVOICE_LINE_GR_SUPPLIER_MISMATCH')
                }
                if (receiptLine.goodsReceipt.warehouseId !== input.supplierLocationId) {
                    throw new BadRequestException('INVOICE_LINE_GR_LOCATION_MISMATCH')
                }
                if (
                    purchaseOrderLine &&
                    receiptLine.purchaseOrderLineId &&
                    receiptLine.purchaseOrderLineId !== purchaseOrderLine.id
                ) {
                    throw new BadRequestException({
                        code: 'INVOICE_LINE_RECEIPT_PO_LINE_MISMATCH',
                        message: 'Dòng phiếu nhận không khớp với dòng đơn mua của hóa đơn.',
                    })
                }
                const allocated = await tx.supplierInvoiceLine.aggregate({
                    where: {
                        receiptLineId: receiptLine.id,
                        invoice: { status: { not: SupplierInvoiceStatus.VOIDED } },
                    },
                    _sum: { actualQty: true },
                })
                if (
                    new Prisma.Decimal(allocated._sum.actualQty ?? 0)
                        .plus(input.qty)
                        .greaterThan(receiptLine.actualQty)
                ) {
                    throw new BadRequestException('INVOICE_QTY_EXCEEDS_RECEIPT_QTY')
                }
                receiptLineId = receiptLine.id
            }

            const qty = new Prisma.Decimal(input.qty)
            const unitPrice = new Prisma.Decimal(input.unitPrice ?? 0)
            const discountPerUnit = new Prisma.Decimal(input.discountAmount ?? 0)
            const netUnitPrice = Prisma.Decimal.max(unitPrice.minus(discountPerUnit), 0)
            const netAmount = qty.mul(netUnitPrice)
            const taxRate = this.normalizeTaxRate(input.taxRate)
            const taxAmount = netAmount.mul(taxRate)
            totalAmount = totalAmount.plus(netAmount).plus(taxAmount)
            preparedLines.push({
                lineNo: index + 1,
                product: { connect: { id: input.productId } },
                ...(purchaseOrderLine
                    ? { purchaseOrderLine: { connect: { id: purchaseOrderLine.id } } }
                    : {}),
                ...(receiptLineId ? { receiptLine: { connect: { id: receiptLineId } } } : {}),
                actualQty: qty,
                unitPrice,
                netAmount,
                taxRate,
                taxAmount,
            })
        }
        if (!legalEntityId) throw new BadRequestException('INVOICE_LEGAL_ENTITY_NOT_FOUND')
        return { preparedLines, legalEntityId, totalAmount: totalAmount.toDecimalPlaces(0) }
    }

    private async assertNotDuplicate(
        tx: Prisma.TransactionClient,
        args: { legalEntityId: string; supplierCustomerId: string; invoiceNo: string; invoiceSymbol?: string; excludeId?: string },
    ) {
        const duplicate = await tx.supplierInvoice.findFirst({
            where: {
                legalEntityId: args.legalEntityId,
                supplierCustomerId: args.supplierCustomerId,
                invoiceNo: args.invoiceNo.trim(),
                invoiceSymbol: args.invoiceSymbol?.trim() || '',
                ...(args.excludeId ? { id: { not: args.excludeId } } : {}),
            },
            select: { id: true },
        })
        if (duplicate) {
            throw new BadRequestException({ code: 'INVOICE_DUPLICATE', message: 'Số hóa đơn và ký hiệu này đã có trên hệ thống.' })
        }
    }

    /**
     * An invoice line must point at the exact purchase-order line.  Looking up
     * by product is ambiguous when the same item is ordered for multiple depots
     * and caused their invoiced quantities to be accumulated into the first row.
     */
    private async resolveInvoicePurchaseOrderLine(
        tx: Prisma.TransactionClient,
        args: {
            purchaseOrderId: string
            purchaseOrderLineId?: string
            productId: string
            supplierLocationId?: string
        },
    ) {
        if (!args.purchaseOrderLineId) {
            throw new BadRequestException({
                code: 'INVOICE_LINE_PURCHASE_ORDER_LINE_REQUIRED',
                message: 'Mỗi dòng hóa đơn của đơn mua phải chọn đúng dòng hàng nguồn.',
            })
        }

        const line = await tx.purchaseOrderLine.findUnique({
            where: { id: args.purchaseOrderLineId },
            select: {
                id: true,
                purchaseOrderId: true,
                productId: true,
                receivingWarehouseId: true,
                plannedReceivingAreaId: true,
            },
        })
        if (!line || line.purchaseOrderId !== args.purchaseOrderId) {
            throw new BadRequestException({
                code: 'INVOICE_LINE_PO_MISMATCH',
                message: 'Dòng hàng được chọn không thuộc đơn mua của hóa đơn.',
            })
        }
        if (line.productId !== args.productId) {
            throw new BadRequestException({
                code: 'INVOICE_LINE_PRODUCT_MISMATCH',
                message: 'Mặt hàng trên hóa đơn không khớp với dòng đơn mua đã chọn.',
            })
        }
        if (line.receivingWarehouseId && line.receivingWarehouseId !== args.supplierLocationId) {
            throw new BadRequestException({
                code: 'INVOICE_LINE_LOCATION_MISMATCH',
                message: 'Kho trên hóa đơn không khớp với kho của dòng đơn mua đã chọn.',
            })
        }
        return line
    }

    private discountPerUnit(line: { actualQty: Prisma.Decimal | null; unitPrice: Prisma.Decimal; netAmount: Prisma.Decimal }) {
        if (!line.actualQty || line.actualQty.isZero()) return new Prisma.Decimal(0)
        const discount = line.unitPrice.minus(line.netAmount.div(line.actualQty)).toDecimalPlaces(4)
        return discount.greaterThan(0) ? discount : new Prisma.Decimal(0)
    }

    async detail(id: string) {
        const inv = await this.prisma.supplierInvoice.findUnique({
            where: { id },
            include: {
                supplier: true,
                inputDraft: { select: { inputId: true } },
                legalEntity: true,
                purchaseOrder: true,
                paymentRequests: { select: { id: true, requestNo: true, status: true } },
                openItem: { include: { allocations: true, entries: true } },
                lines: {
                    orderBy: { lineNo: 'asc' },
                    include: {
                        product: true,
                        purchaseOrderLine: { include: { receivingWarehouse: true, plannedReceivingArea: true } },
                        receiptLine: {
                            include: {
                                goodsReceipt: { include: { warehouse: true } },
                            },
                        },
                    },
                },
            },
        })
        if (!inv) throw new NotFoundException('INVOICE_NOT_FOUND')
        const payableSettlement = inv.openItem
            ? {
                  ...inv.openItem,
                  supplierCustomerId: inv.openItem.supplierPartyId,
                  type: inv.openItem.settlementType,
                  amountTotal: inv.openItem.originalAmount,
                  amountSettled: inv.openItem.originalAmount.minus(inv.openItem.outstandingAmount),
                  status:
                      inv.openItem.status === PayableOpenItemStatus.PARTIALLY_SETTLED
                          ? 'PARTIAL'
                          : inv.openItem.status === PayableOpenItemStatus.VOIDED
                            ? 'VOID'
                            : inv.openItem.status,
              }
            : null
        return {
            ...inv,
            status: inv.status === SupplierInvoiceStatus.VOIDED ? 'VOID' : inv.status,
            payableSettlementId: inv.openItem?.id ?? null,
            payableSettlement,
            lines: inv.lines.map((line) => {
                const receipt = line.receiptLine?.goodsReceipt
                const supplierLocation = receipt?.warehouse ?? line.purchaseOrderLine?.receivingWarehouse ?? null
                return {
                    ...line,
                    supplierLocationId: supplierLocation?.id ?? null,
                    supplierLocation,
                    supplierLocationAreaId: line.purchaseOrderLine?.plannedReceivingAreaId ?? null,
                    supplierLocationArea: line.purchaseOrderLine?.plannedReceivingArea ?? null,
                    qty: line.actualQty,
                    standardQtyV15: line.receiptLine?.v15Qty ?? null,
                    tempC: line.receiptLine?.temperatureC ?? null,
                    density: line.receiptLine?.density ?? null,
                    // Chiết khấu / đơn vị không lưu riêng: đơn giá gốc − thành tiền sau CK / số lượng.
                    discountAmount: this.discountPerUnit(line),
                    taxRate: line.taxRate.mul(100),
                    goodsReceiptId: line.receiptLine?.goodsReceiptId ?? null,
                }
            }),
        }
    }

    private async postCommercialLotInvoice(tx: Prisma.TransactionClient, invoice: any) {
        if (!invoice.purchaseOrderId) return
        const purchaseOrder = await tx.purchaseOrder.findUnique({
            where: { id: invoice.purchaseOrderId },
            select: {
                id: true,
                orderType: true,
                supplierCustomerId: true,
                status: true,
                releaseCode: true,
            },
        })
        if (!purchaseOrder || purchaseOrder.orderType !== 'LOT') return

        for (const invoiceLine of invoice.lines) {
            if (!invoiceLine.purchaseOrderLineId || invoiceLine.actualQty == null) {
                throw new BadRequestException('LOT_INVOICE_LINE_MUST_MATCH_PURCHASE_ORDER_LINE')
            }
            const existingAllocation = await tx.commercialLotInvoiceAllocation.findUnique({
                where: { supplierInvoiceLineId: invoiceLine.id },
                select: { id: true },
            })
            if (existingAllocation) continue

            const purchaseOrderLine = await tx.purchaseOrderLine.findUnique({
                where: { id: invoiceLine.purchaseOrderLineId },
                select: {
                    id: true,
                    purchaseOrderId: true,
                    productId: true,
                    receivingWarehouseId: true,
                    plannedReceivingAreaId: true,
                    orderedQty: true,
                },
            })
            if (!purchaseOrderLine || purchaseOrderLine.purchaseOrderId !== purchaseOrder.id) {
                throw new BadRequestException('LOT_INVOICE_LINE_PO_MISMATCH')
            }
            if (!purchaseOrderLine.receivingWarehouseId && !purchaseOrderLine.plannedReceivingAreaId) {
                throw new BadRequestException('LOT_RECEIVING_SCOPE_REQUIRED')
            }

            const position = await tx.commercialLotPosition.upsert({
                where: { purchaseOrderLineId: purchaseOrderLine.id },
                create: {
                    purchaseOrderLineId: purchaseOrderLine.id,
                    supplierCustomerId: purchaseOrder.supplierCustomerId,
                    plannedWarehouseId: purchaseOrderLine.receivingWarehouseId,
                    plannedWarehouseAreaId: purchaseOrderLine.plannedReceivingAreaId,
                    productId: purchaseOrderLine.productId,
                    releaseCode: purchaseOrder.releaseCode,
                },
                update: purchaseOrder.releaseCode
                    ? { releaseCode: purchaseOrder.releaseCode }
                    : {},
            })
            const qty = new Prisma.Decimal(invoiceLine.actualQty)
            const nextInvoicedQty = position.invoicedQty.plus(qty)
            if (nextInvoicedQty.greaterThan(purchaseOrderLine.orderedQty)) {
                throw new BadRequestException({
                    code: 'LOT_INVOICE_QTY_EXCEEDS_ORDERED_QTY',
                    message: 'Tổng lượng hóa đơn không được vượt số lượng đặt mua.',
                })
            }

            await tx.commercialLotInvoiceAllocation.create({
                data: {
                    commercialLotPositionId: position.id,
                    supplierInvoiceLineId: invoiceLine.id,
                    qty,
                    accountingValue: invoiceLine.netAmount,
                },
            })
            await tx.commercialLotPosition.update({
                where: { id: position.id },
                data: {
                    invoicedQty: { increment: qty },
                    accountingValue: { increment: invoiceLine.netAmount },
                    version: { increment: 1 },
                },
            })
        }

        if (purchaseOrder.status === 'APPROVED') {
            await tx.purchaseOrder.update({
                where: { id: purchaseOrder.id },
                data: { status: 'IN_PROGRESS', version: { increment: 1 } },
            })
        }
    }

    async post(id: string, payload?: { note?: string }, actorId?: string | null, canPostMisa = false) {
        await this.prisma.$transaction(async (tx) => {
            const inv = await tx.supplierInvoice.findUnique({
                where: { id },
                include: {
                    lines: { include: { receiptLine: true } },
                    inputDraft: true,
                    openItem: true,
                    purchaseOrder: {
                        select: { id: true, orderNo: true, orderType: true, createdById: true },
                    },
                },
            })
            if (!inv) throw new NotFoundException('INVOICE_NOT_FOUND')
            if (inv.status === SupplierInvoiceStatus.POSTED && inv.openItem) return
            if (inv.status !== SupplierInvoiceStatus.DRAFT) throw new BadRequestException('INVOICE_NOT_DRAFT')

            if (inv.inputDraft) {
                if (!canPostMisa) throw new ForbiddenException('Cần quyền cập nhật đơn mua và xem hóa đơn đầu vào để ghi sổ nháp MISA.')
                await assertSourceCurrent(tx, inv.inputDraft)
            }
            const now = new Date()
            const updated = await tx.supplierInvoice.updateMany({
                where: { id, status: SupplierInvoiceStatus.DRAFT, version: inv.version },
                data: {
                    status: SupplierInvoiceStatus.POSTED,
                    postedAt: now,
                    postedById: actorId ?? null,
                    note: payload?.note ?? inv.note,
                    version: { increment: 1 },
                },
            })
            if (updated.count !== 1) throw new BadRequestException('INVOICE_CONCURRENTLY_CHANGED')

            if (inv.openItem) {
                // Hóa đơn đã bỏ ghi sổ rồi ghi lại: mở lại đúng công nợ cũ với số tiền mới.
                await tx.payableOpenItem.update({
                    where: { id: inv.openItem.id },
                    data: {
                        originalAmount: inv.totalAmount,
                        outstandingAmount: inv.totalAmount,
                        status: PayableOpenItemStatus.OPEN,
                        version: { increment: 1 },
                        entries: {
                            create: {
                                type: PayableEntryType.OPEN,
                                amountDelta: inv.totalAmount,
                                idempotencyKey: `invoice:${inv.id}:open:${inv.version}`,
                                effectiveAt: now,
                            },
                        },
                    },
                })
            } else {
                await tx.payableOpenItem.create({
                    data: {
                        supplierInvoiceId: inv.id,
                        legalEntityId: inv.legalEntityId,
                        supplierPartyId: inv.supplierCustomerId,
                        currency: inv.currency,
                        originalAmount: inv.totalAmount,
                        outstandingAmount: inv.totalAmount,
                        entries: {
                            create: {
                                type: PayableEntryType.OPEN,
                                amountDelta: inv.totalAmount,
                                idempotencyKey: `invoice:${inv.id}:open`,
                                effectiveAt: now,
                            },
                        },
                    },
                })
            }
            await this.postCommercialLotInvoice(tx, inv)
            // Đơn lô chi trước theo đơn: tiền đã chi tự trừ vào công nợ hóa đơn vừa ghi sổ.
            if (inv.purchaseOrderId) await applyOrderPrepayments(tx, inv.purchaseOrderId)
            await this.accountingInventory.postPurchaseInvoice(tx, {
                supplierInvoiceId: inv.id,
                actorId,
            })
            const receiptIds = [
                ...new Set(inv.lines.map((line) => line.receiptLine?.goodsReceiptId).filter(Boolean)),
            ] as string[]
            for (const goodsReceiptId of receiptIds) {
                await this.receiptPosting.releasePendingForInvoice(tx, {
                    goodsReceiptId,
                    supplierInvoiceId: inv.id,
                    occurredAt: now,
                    actorId,
                })
            }
            // Hàng chờ hóa đơn vừa được mở bán: bù ngay cho các đơn bán đang chờ bù, trước khi
            // đơn mới nào kịp giữ. Tiến trình nền không nạp module bán hàng thì bỏ qua.
            const releasedProductIds = [
                ...new Set(
                    inv.lines
                        .filter((line) => line.receiptLine)
                        .map((line) => line.receiptLine!.productId),
                ),
            ]
            if (this.salesOrderWorkflow && releasedProductIds.length) {
                await this.salesOrderWorkflow.backfillHoldReallocations(tx, {
                    productIds: releasedProductIds,
                    actor: { userId: actorId ?? null },
                })
            }
            if (inv.purchaseOrder?.orderType === 'LOT') {
                await this.notificationOutbox.emit(
                    {
                        eventType: PURCHASE_NOTIFICATION_EVENTS.INVOICE_POSTED,
                        aggregateType: 'COMMERCIAL_PURCHASE_INVOICE',
                        aggregateId: inv.id,
                        dedupeKey: `${PURCHASE_NOTIFICATION_EVENTS.INVOICE_POSTED}:${inv.id}`,
                        payload: {
                            entityType: 'COMMERCIAL_PURCHASE',
                            entityId: inv.purchaseOrder.id,
                            orderNo: inv.purchaseOrder.orderNo,
                            invoiceNo: inv.invoiceNo,
                            recipientUserIds: inv.purchaseOrder.createdById
                                ? [inv.purchaseOrder.createdById]
                                : [],
                            excludeUserIds: actorId ? [actorId] : [],
                        },
                    },
                    tx,
                )
            }
        })
        return this.detail(id)
    }

    /** Đọc số / ký hiệu / ngày từ PDF hóa đơn, không lưu file (file đã lưu vào hồ sơ đơn). */
    async parsePdf(file: Express.Multer.File) {
        if (!file?.buffer?.length) throw new BadRequestException('File is required')
        const isPdf = file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname ?? '')
        if (!isPdf) return { extracted: null }
        try {
            return { extracted: await this.parsePdfBuffer(file.buffer) }
        } catch {
            return { extracted: null }
        }
    }

    private async loadEditable(tx: Prisma.TransactionClient, id: string) {
        const inv = await tx.supplierInvoice.findUnique({
            where: { id },
            include: {
                lines: { include: { commercialLotAllocation: true } },
                inputDraft: true,
                openItem: true,
                paymentRequests: { select: { id: true, requestNo: true, status: true } },
            },
        })
        if (!inv) throw new NotFoundException('INVOICE_NOT_FOUND')
        if (inv.status !== SupplierInvoiceStatus.DRAFT) {
            throw new BadRequestException({
                code: 'INVOICE_NOT_DRAFT',
                message: 'Hóa đơn đã ghi sổ: bỏ ghi sổ trước khi sửa hoặc xóa.',
            })
        }
        return inv
    }

    /** Gỡ số lượng hóa đơn khỏi lô (hóa đơn đơn lô giữ lô ngay từ lúc nhập). */
    private async releaseLotAllocations(
        tx: Prisma.TransactionClient,
        lines: Array<{ commercialLotAllocation: { id: string; commercialLotPositionId: string; qty: Prisma.Decimal; accountingValue: Prisma.Decimal } | null }>,
    ) {
        const positionIds = new Set<string>()
        for (const line of lines) {
            const allocation = line.commercialLotAllocation
            if (!allocation) continue
            await tx.commercialLotInvoiceAllocation.delete({ where: { id: allocation.id } })
            await tx.commercialLotPosition.update({
                where: { id: allocation.commercialLotPositionId },
                data: {
                    invoicedQty: { decrement: allocation.qty },
                    accountingValue: { decrement: allocation.accountingValue },
                    version: { increment: 1 },
                },
            })
            positionIds.add(allocation.commercialLotPositionId)
        }
        return positionIds
    }

    /** Hàng đã rút khỏi lô phải còn hóa đơn che đủ. */
    private async assertWithdrawnCovered(tx: Prisma.TransactionClient, positionIds: Set<string>) {
        if (!positionIds.size) return
        const positions = await tx.commercialLotPosition.findMany({
            where: { id: { in: [...positionIds] } },
            select: { invoicedQty: true, withdrawnQty: true },
        })
        if (positions.some((position) => position.withdrawnQty.greaterThan(position.invoicedQty))) {
            throw new BadRequestException({
                code: 'LOT_INVOICE_ALREADY_WITHDRAWN',
                message: 'Hàng của hóa đơn đã được rút khỏi lô: số lượng hóa đơn không được nhỏ hơn số đã rút.',
            })
        }
    }

    /** Sửa hóa đơn nháp: thay phần đầu, file và toàn bộ dòng; đơn lô tính lại số lượng có hóa đơn. */
    async update(id: string, dto: UpdateSupplierInvoiceDto) {
        await this.prisma.$transaction(async (tx) => {
            const inv = await this.loadEditable(tx, id)
            if (inv.inputDraft) throw new BadRequestException('Bản nháp lấy từ MISA được giữ nguyên. Muốn thay đổi, hãy xóa nháp và chọn lại hóa đơn.')
            const released = await this.releaseLotAllocations(tx, inv.lines)
            await tx.supplierInvoiceLine.deleteMany({ where: { invoiceId: id } })

            const { preparedLines, legalEntityId, totalAmount } = await this.prepareLines(tx, {
                supplierCustomerId: inv.supplierCustomerId,
                purchaseOrderId: inv.purchaseOrderId,
                lines: dto.lines,
            })
            if (legalEntityId !== inv.legalEntityId) throw new BadRequestException('INVOICE_LINES_MUST_BELONG_TO_ONE_LEGAL_ENTITY')
            await this.assertNotDuplicate(tx, {
                legalEntityId,
                supplierCustomerId: inv.supplierCustomerId,
                invoiceNo: dto.invoiceNo,
                invoiceSymbol: dto.invoiceSymbol,
                excludeId: id,
            })

            const changed = await tx.supplierInvoice.updateMany({
                where: { id, status: SupplierInvoiceStatus.DRAFT, version: inv.version },
                data: {
                    invoiceNo: dto.invoiceNo.trim(),
                    invoiceSymbol: dto.invoiceSymbol?.trim() || '',
                    invoiceTemplate: dto.invoiceTemplate?.trim() || null,
                    invoiceDate: new Date(dto.invoiceDate),
                    totalAmount,
                    note: dto.note?.trim() || null,
                    ...(dto.sourceFileUrl !== undefined
                        ? {
                              sourceFileId: dto.sourceFileId ?? null,
                              sourceFileUrl: dto.sourceFileUrl ?? null,
                              sourceFileName: dto.sourceFileName ?? null,
                              sourceFileChecksum: dto.sourceFileChecksum ?? null,
                          }
                        : {}),
                    version: { increment: 1 },
                },
            })
            if (changed.count !== 1) throw new BadRequestException('INVOICE_CONCURRENTLY_CHANGED')
            await tx.supplierInvoice.update({ where: { id }, data: { lines: { create: preparedLines } } })

            const invoice = await tx.supplierInvoice.findUniqueOrThrow({ where: { id }, include: { lines: true } })
            await this.postCommercialLotInvoice(tx, invoice)
            const positions = await tx.commercialLotInvoiceAllocation.findMany({
                where: { supplierInvoiceLine: { invoiceId: id } },
                select: { commercialLotPositionId: true },
            })
            positions.forEach((position) => released.add(position.commercialLotPositionId))
            await this.assertWithdrawnCovered(tx, released)
        })
        return this.detail(id)
    }

    /** Xóa hóa đơn nháp (nhập nhầm / NCC hủy). File vẫn giữ trong hồ sơ đơn. */
    async remove(id: string) {
        await this.prisma.$transaction(async (tx) => {
            const inv = await this.loadEditable(tx, id)
            const activeRequest = inv.paymentRequests.find((request) => request.status !== 'CANCELLED')
            if (activeRequest) {
                throw new BadRequestException({
                    code: 'INVOICE_HAS_PAYMENT_REQUEST',
                    message: `Hóa đơn đang gắn đề nghị thanh toán ${activeRequest.requestNo}: hủy đề nghị trước khi xóa.`,
                })
            }
            const released = await this.releaseLotAllocations(tx, inv.lines)
            await this.assertWithdrawnCovered(tx, released)
            await tx.supplierInvoiceLine.deleteMany({ where: { invoiceId: id } })
            if (inv.openItem) {
                // Công nợ của lần ghi sổ trước (đã đảo về 0) giữ lại làm lịch sử, chỉ tách khỏi hóa đơn.
                await tx.payableOpenItem.update({
                    where: { id: inv.openItem.id },
                    data: {
                        supplierInvoiceId: null,
                        note: `HĐ ${inv.invoiceSymbol ? `${inv.invoiceSymbol}-` : ''}${inv.invoiceNo} đã xóa`,
                        version: { increment: 1 },
                    },
                })
            }
            const deleted = await tx.supplierInvoice.deleteMany({ where: { id, version: inv.version } })
            if (deleted.count !== 1) throw new BadRequestException('INVOICE_CONCURRENTLY_CHANGED')
        })
        return { id }
    }

    /**
     * Bỏ ghi sổ để sửa lại hóa đơn: đảo công nợ (tiền trả trước đã trừ quay về đơn), đảo bút tồn kế toán,
     * hóa đơn về nháp. Số lượng hóa đơn trên lô giữ nguyên như hóa đơn nháp. Ghi sổ lại dùng lại công nợ cũ.
     */
    async unpost(id: string, actorId?: string | null) {
        await this.prisma.$transaction(async (tx) => {
            const inv = await tx.supplierInvoice.findUnique({
                where: { id },
                include: {
                    lines: { select: { receiptLineId: true } },
                    openItem: { include: { allocations: { where: { status: 'ACTIVE' } } } },
                },
            })
            if (!inv) throw new NotFoundException('INVOICE_NOT_FOUND')
            if (inv.status !== SupplierInvoiceStatus.POSTED) {
                throw new BadRequestException({ code: 'INVOICE_NOT_POSTED', message: 'Hóa đơn chưa ghi sổ.' })
            }
            if (inv.lines.some((line) => line.receiptLineId)) {
                throw new BadRequestException({
                    code: 'INVOICE_HAS_RECEIPT',
                    message: 'Hóa đơn gắn phiếu nhập kho, không bỏ ghi sổ được.',
                })
            }
            if (inv.openItem?.allocations.length) {
                throw new BadRequestException({
                    code: 'SETTLEMENT_ALREADY_ALLOCATED',
                    message: 'Hóa đơn đã khớp tiền chi ở ngân hàng: gỡ khớp trước khi bỏ ghi sổ.',
                })
            }

            const now = new Date()
            if (inv.openItem) {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ap:${inv.openItem.id}`}))`
                // Đảo các lần trừ tiền trả trước để tiền quay về đơn.
                const prepayEntries = await tx.payableLedgerEntry.findMany({
                    where: {
                        openItemId: inv.openItem.id,
                        idempotencyKey: { startsWith: PREPAY_KEY_PREFIX },
                        type: PayableEntryType.PAYMENT,
                        reversedBy: { is: null },
                    },
                })
                let outstanding = new Prisma.Decimal(inv.openItem.outstandingAmount)
                for (const entry of prepayEntries) {
                    await tx.payableLedgerEntry.create({
                        data: {
                            openItemId: inv.openItem.id,
                            type: PayableEntryType.REVERSAL,
                            amountDelta: entry.amountDelta.negated(),
                            reversalOfId: entry.id,
                            idempotencyKey: `${entry.idempotencyKey}:reversal`,
                            effectiveAt: now,
                        },
                    })
                    outstanding = outstanding.minus(entry.amountDelta)
                }
                if (!outstanding.isZero()) {
                    await tx.payableLedgerEntry.create({
                        data: {
                            openItemId: inv.openItem.id,
                            type: PayableEntryType.REVERSAL,
                            amountDelta: outstanding.negated(),
                            idempotencyKey: `invoice:${inv.id}:unpost:${inv.version}`,
                            effectiveAt: now,
                        },
                    })
                }
                await tx.payableOpenItem.update({
                    where: { id: inv.openItem.id },
                    data: { outstandingAmount: 0, status: PayableOpenItemStatus.VOIDED, version: { increment: 1 } },
                })
            }

            const changed = await tx.supplierInvoice.updateMany({
                where: { id, status: SupplierInvoiceStatus.POSTED, version: inv.version },
                data: { status: SupplierInvoiceStatus.DRAFT, postedAt: null, postedById: null, version: { increment: 1 } },
            })
            if (changed.count !== 1) throw new BadRequestException('INVOICE_CONCURRENTLY_CHANGED')
            await this.accountingInventory.reverseInvoicePosting(tx, {
                sourceType: 'SUPPLIER_INVOICE',
                sourceId: inv.id,
                actorId,
                effectiveAt: now,
            })
            // Tiền trả trước vừa quay về đơn trừ tiếp vào hóa đơn khác còn nợ của đơn (nếu có).
            if (inv.purchaseOrderId) await applyOrderPrepayments(tx, inv.purchaseOrderId)
        })
        return this.detail(id)
    }

    async void(id: string, payload?: { reason?: string }) {
        await this.prisma.$transaction(async (tx) => {
            const inv = await tx.supplierInvoice.findUnique({
                where: { id },
                include: {
                    lines: {
                        include: {
                            receiptLine: true,
                            commercialLotAllocation: { include: { commercialLotPosition: true } },
                        },
                    },
                    openItem: { include: { allocations: { where: { status: 'ACTIVE' } } } },
                },
            })
            if (!inv) throw new NotFoundException('INVOICE_NOT_FOUND')
            if (inv.status !== SupplierInvoiceStatus.POSTED) throw new BadRequestException('INVOICE_NOT_POSTED')
            if (inv.openItem?.allocations.length) throw new BadRequestException('SETTLEMENT_ALREADY_ALLOCATED')

            const now = new Date()
            for (const line of inv.lines) {
                const allocation = line.commercialLotAllocation
                if (!allocation) continue
                const position = allocation.commercialLotPosition
                const remainingInvoiced = position.invoicedQty.minus(allocation.qty)
                if (position.withdrawnQty.greaterThan(remainingInvoiced)) {
                    throw new BadRequestException({
                        code: 'LOT_INVOICE_ALREADY_WITHDRAWN',
                        message: 'Không thể hủy hóa đơn vì hàng của hóa đơn đã được rút.',
                    })
                }
                await tx.commercialLotInvoiceAllocation.delete({ where: { id: allocation.id } })
                await tx.commercialLotPosition.update({
                    where: { id: position.id },
                    data: {
                        invoicedQty: { decrement: allocation.qty },
                        accountingValue: { decrement: allocation.accountingValue },
                        version: { increment: 1 },
                    },
                })
            }
            if (inv.openItem) {
                await tx.payableLedgerEntry.create({
                    data: {
                        openItemId: inv.openItem.id,
                        type: PayableEntryType.REVERSAL,
                        amountDelta: inv.openItem.outstandingAmount.negated(),
                        idempotencyKey: `invoice:${inv.id}:void`,
                        effectiveAt: now,
                    },
                })
                await tx.payableOpenItem.update({
                    where: { id: inv.openItem.id },
                    data: {
                        outstandingAmount: 0,
                        status: PayableOpenItemStatus.VOIDED,
                        version: { increment: 1 },
                    },
                })
            }
            await tx.supplierInvoice.update({
                where: { id: inv.id },
                data: {
                    status: SupplierInvoiceStatus.VOIDED,
                    note: payload?.reason ?? inv.note,
                    version: { increment: 1 },
                },
            })
            // Tiền trả trước đã trừ vào hóa đơn này quay về đơn, trừ tiếp vào hóa đơn còn nợ khác.
            if (inv.purchaseOrderId) await applyOrderPrepayments(tx, inv.purchaseOrderId)
            await this.accountingInventory.reverseInvoicePosting(tx, {
                sourceType: 'SUPPLIER_INVOICE',
                sourceId: inv.id,
            })
            const receiptIds = [
                ...new Set(inv.lines.map((line) => line.receiptLine?.goodsReceiptId).filter(Boolean)),
            ] as string[]
            for (const goodsReceiptId of receiptIds) {
                await this.receiptPosting.restorePendingForVoidedInvoice(tx, {
                    goodsReceiptId,
                    supplierInvoiceId: inv.id,
                    occurredAt: now,
                })
            }
        })
        return this.detail(id)
    }
}
