import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { auditLine, auditMoney, recordAudit } from 'src/audit/audit-record'
import {
    BankTxnDirection,
    BankTxnMatchStatus,
    BankTxnReconciliationStatus,
    PaymentPlanLineStatus,
    PaymentPlanStatus,
    Prisma,
    TermPaymentBatchFileType,
    TermPaymentBatchItemStatus,
    TermPaymentBatchStatus,
    TermBankInstructionStatus,
    TermPaymentRequestStatus,
    PurchaseBizType,
} from '@prisma/client'
import * as crypto from 'crypto'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { UploadService } from 'src/modules/uploads/uploads.service'
import { CommercialPaymentReconciliationService } from './commercial-payment-reconciliation.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { PURCHASE_NOTIFICATION_EVENTS } from 'src/modules/notifications/notification-events'
import { PAYABLE_REQUEST_STATUSES } from 'src/modules/purchases/commercial-payments/payment-request-status'

/** Đề nghị kiểu cũ (trước kế hoạch thanh toán) còn trạng thái nháp / đã gửi. */
const LEGACY_OPEN_REQUEST: TermPaymentRequestStatus[] = [TermPaymentRequestStatus.DRAFT, TermPaymentRequestStatus.SUBMITTED]
/** Đề nghị lập bảng kê theo cả đề nghị: chưa có kế hoạch, hoặc kế hoạch chưa có đợt nào. */
const NO_PLAN_LINES = { OR: [{ plan: null }, { plan: { lines: { none: {} } } }] } satisfies Prisma.PurchaseTermPaymentRequestWhereInput
import { CreateTermPaymentBatchDto, MatchTermPaymentBatchItemDto, QueryTermPaymentBatchesDto, UploadTermPaymentBatchFileDto } from './dto/term-payment-batch.dto'

/** Dòng bảng kê còn hiệu lực: đề nghị / đợt đang nằm trong một bảng kê chưa hủy. */
const ACTIVE_ITEM_STATUSES: TermPaymentBatchItemStatus[] = [
    TermPaymentBatchItemStatus.PENDING,
    TermPaymentBatchItemStatus.SENT,
    TermPaymentBatchItemStatus.PARTIALLY_PAID,
    TermPaymentBatchItemStatus.PAID,
]

@Injectable()
export class TermPaymentBatchesService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly uploadService: UploadService,
        private readonly commercialReconciliation: CommercialPaymentReconciliationService,
        private readonly notificationOutbox: NotificationOutboxService,
    ) {}

    private toDateOnly(value?: string | null): Date {
        if (!value) return new Date()
        return new Date(`${value}T00:00:00.000Z`)
    }

    private fileChecksum(file: Express.Multer.File) {
        const source = file.buffer
        if (!source) return null
        return crypto.createHash('sha256').update(source).digest('hex')
    }

    private period(date: Date): string {
        const year = date.getUTCFullYear()
        const month = String(date.getUTCMonth() + 1).padStart(2, '0')
        return `${year}${month}`
    }

    private async generateBatchNo(tx: Prisma.TransactionClient, batchDate: Date) {
        const period = this.period(batchDate)
        const sequence = await tx.documentSequence.upsert({
            where: {
                moduleCode_period: {
                    moduleCode: 'TERM_PAY_BATCH',
                    period,
                },
            },
            create: {
                moduleCode: 'TERM_PAY_BATCH',
                period,
                currentNo: 1,
            },
            update: {
                currentNo: {
                    increment: 1,
                },
            },
        })

        return `BKTT-${period}-${String(sequence.currentNo).padStart(4, '0')}`
    }

    /**
     * Lệnh ghép sao kê của một dòng bảng kê. Dòng gắn đợt chỉ tính lệnh của chính nó (một đề nghị có
     * nhiều đợt); dòng kiểu cũ tính theo cả đề nghị như trước.
     */
    private instructionScope(item: { id: string; paymentRequestId: string; planLineId: string | null }) {
        return item.planLineId ? { batchItemId: item.id } : { paymentRequestId: item.paymentRequestId }
    }

    private async refreshBatchStatus(tx: Prisma.TransactionClient, batchId: string) {
        const items = await tx.termPaymentBatchItem.findMany({
            where: { batchId },
        })

        const active = items.filter((x) => x.status !== TermPaymentBatchItemStatus.CANCELLED && x.status !== TermPaymentBatchItemStatus.FAILED)
        const totalAmount = active.reduce((sum, x) => sum + Number(x.amountVnd || 0), 0)
        const paidAmount = active.reduce((sum, x) => sum + Number(x.paidAmountVnd || 0), 0)

        let status: TermPaymentBatchStatus = TermPaymentBatchStatus.DRAFT
        if (active.length > 0 && active.every((x) => x.status === TermPaymentBatchItemStatus.PAID)) {
            status = TermPaymentBatchStatus.PAID
        } else if (paidAmount > 0 || active.some((x) => x.status === TermPaymentBatchItemStatus.PARTIALLY_PAID)) {
            status = TermPaymentBatchStatus.PARTIALLY_PAID
        } else if (active.some((x) => x.status === TermPaymentBatchItemStatus.SENT)) {
            status = TermPaymentBatchStatus.SENT_TO_BANK
        }

        return tx.termPaymentBatch.update({
            where: { id: batchId },
            data: {
                totalAmountVnd: new Prisma.Decimal(totalAmount),
                itemCount: active.length,
                status,
            },
        })
    }

    /**
     * Việc chờ lập bảng kê. Đề nghị có kế hoạch hiện theo từng đợt (kind = LINE), duyệt hay chưa đều được:
     * kế hoạch chỉ để biết, không chặn chi. Đề nghị chưa có kế hoạch hiện cả đề nghị (kind = REQUEST).
     */
    async listPendingPaymentRequests() {
        const [requests, lines] = await Promise.all([
            this.prisma.purchaseTermPaymentRequest.findMany({
                where: {
                    purchaseOrder: { bizType: PurchaseBizType.TERM },
                    ...NO_PLAN_LINES,
                    status: { in: [...PAYABLE_REQUEST_STATUSES, ...LEGACY_OPEN_REQUEST] },
                    batchItems: { none: { status: { in: ACTIVE_ITEM_STATUSES } } },
                },
                include: { purchaseOrder: { include: { supplier: true } } },
                orderBy: [{ requestDate: 'asc' }, { createdAt: 'asc' }],
            }),
            this.prisma.paymentRequestPlanLine.findMany({
                where: {
                    status: { not: PaymentPlanLineStatus.PAID },
                    plan: {
                        paymentRequest: {
                            purchaseOrder: { bizType: PurchaseBizType.TERM },
                            status: { in: PAYABLE_REQUEST_STATUSES },
                        },
                    },
                    batchItems: { none: { status: { in: ACTIVE_ITEM_STATUSES } } },
                },
                include: {
                    bankAccount: { select: { id: true, bankCode: true, bankName: true, accountNo: true } },
                    plan: {
                        include: {
                            lines: { select: { id: true }, orderBy: [{ sortOrder: 'asc' }, { plannedDate: 'asc' }] },
                            paymentRequest: { include: { purchaseOrder: { include: { supplier: true } } } },
                        },
                    },
                },
                orderBy: [{ plannedDate: 'asc' }, { sortOrder: 'asc' }],
            }),
        ])

        const lineRows = lines.map((line) => {
            const request = line.plan.paymentRequest
            return {
                id: line.id,
                kind: 'LINE' as const,
                paymentRequestId: request.id,
                planLineId: line.id,
                lineNo: line.plan.lines.findIndex((item) => item.id === line.id) + 1,
                lineCount: line.plan.lines.length,
                plannedDate: line.plannedDate,
                method: line.method,
                lenderBankName: line.lenderBankName,
                bankAccount: line.bankAccount,
                beneficiaryBankName: line.beneficiaryBankName,
                beneficiaryAccountNo: line.beneficiaryAccountNo,
                requestNo: request.requestNo,
                requestDate: request.requestDate,
                purchaseOrderId: request.purchaseOrderId,
                orderNo: request.purchaseOrder.orderNo,
                supplierName: request.supplierName || request.purchaseOrder.supplier?.name || null,
                amountVnd: Number(line.amountVnd || 0),
                currency: request.currency,
                paymentDeadline: request.paymentDeadline,
                content: request.content,
                status: request.status,
                createdAt: request.createdAt,
            }
        })
        const requestRows = requests.map((item) => ({
            id: item.id,
            kind: 'REQUEST' as const,
            paymentRequestId: item.id,
            planLineId: null,
            requestNo: item.requestNo,
            requestDate: item.requestDate,
            purchaseOrderId: item.purchaseOrderId,
            orderNo: item.purchaseOrder.orderNo,
            supplierName: item.supplierName || item.purchaseOrder.supplier?.name || null,
            amountVnd: Number(item.amountVnd || 0),
            currency: item.currency,
            paymentDeadline: item.paymentDeadline,
            content: item.content,
            status: item.status,
            createdAt: item.createdAt,
        }))
        return [...lineRows, ...requestRows]
    }

    async createBatch(dto: CreateTermPaymentBatchDto) {
        const requestIds = [...new Set(dto.paymentRequestIds || [])]
        const lineIds = [...new Set(dto.planLineIds || [])]
        if (!requestIds.length && !lineIds.length) {
            throw new BadRequestException('TERM_PAYMENT_REQUEST_IDS_REQUIRED')
        }

        const batchDate = this.toDateOnly(dto.batchDate)

        return this.prisma.$transaction(async (tx) => {
            if (dto.bankAccountId) {
                const bankAccount = await tx.bankAccount.findUnique({ where: { id: dto.bankAccountId } })
                if (!bankAccount) throw new BadRequestException('BANK_ACCOUNT_NOT_FOUND')
            }

            // Đề nghị chưa có kế hoạch (hoặc kế hoạch chưa có đợt): một dòng bảng kê là phần còn phải chi của đề nghị.
            const requests = requestIds.length
                ? await tx.purchaseTermPaymentRequest.findMany({
                      where: {
                          id: { in: requestIds },
                          purchaseOrder: { bizType: PurchaseBizType.TERM },
                          ...NO_PLAN_LINES,
                          status: { in: [...PAYABLE_REQUEST_STATUSES, ...LEGACY_OPEN_REQUEST] },
                      },
                      include: {
                          purchaseOrder: { include: { supplier: true } },
                          batchItems: { where: { status: { in: ACTIVE_ITEM_STATUSES } } },
                      },
                  })
                : []
            // Phần đã chi qua các dòng bảng kê trước (đã khớp) thì không chi lại.
            const paidBefore = new Map<string, Prisma.Decimal>()
            if (requests.length) {
                const paidItems = await tx.termPaymentBatchItem.groupBy({
                    by: ['paymentRequestId'],
                    where: { paymentRequestId: { in: requests.map((x) => x.id) }, status: { notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED] } },
                    _sum: { paidAmountVnd: true },
                })
                for (const row of paidItems) paidBefore.set(row.paymentRequestId, row._sum.paidAmountVnd ?? new Prisma.Decimal(0))
            }
            const remainingOf = (request: { id: string; amountVnd: Prisma.Decimal }) =>
                Prisma.Decimal.max(0, request.amountVnd.minus(paidBefore.get(request.id) ?? 0))
            if (requests.length !== requestIds.length) {
                throw new BadRequestException('TERM_PAYMENT_REQUEST_NOT_FOUND_OR_CANCELLED')
            }
            const used = requests.find((x) => x.batchItems.length > 0)
            if (used) {
                throw new BadRequestException(`TERM_PAYMENT_REQUEST_ALREADY_IN_BATCH:${used.requestNo}`)
            }

            // Đề nghị có kế hoạch đã duyệt: một dòng bảng kê là một đợt. Khóa theo đề nghị (cùng khóa
            // với lập / điều chỉnh kế hoạch) để một đợt không vào hai bảng kê và không bị sửa giữa chừng.
            const lineOwners = lineIds.length
                ? await tx.paymentRequestPlanLine.findMany({
                      where: { id: { in: lineIds } },
                      select: { plan: { select: { paymentRequestId: true } } },
                  })
                : []
            for (const requestId of [...new Set(lineOwners.map((line) => line.plan.paymentRequestId))].sort()) {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payreq:${requestId}`}))`
            }
            const lines = lineIds.length
                ? await tx.paymentRequestPlanLine.findMany({
                      where: {
                          id: { in: lineIds },
                          plan: {
                              paymentRequest: {
                                  purchaseOrder: { bizType: PurchaseBizType.TERM },
                                  status: { in: PAYABLE_REQUEST_STATUSES },
                              },
                          },
                      },
                      include: {
                          batchItems: { where: { status: { in: ACTIVE_ITEM_STATUSES } } },
                          plan: {
                              include: {
                                  lines: { select: { id: true }, orderBy: [{ sortOrder: 'asc' }, { plannedDate: 'asc' }] },
                                  paymentRequest: { include: { purchaseOrder: { include: { supplier: true } } } },
                              },
                          },
                      },
                  })
                : []
            if (lines.length !== lineIds.length) {
                throw new BadRequestException({
                    code: 'PAYMENT_PLAN_LINE_NOT_READY',
                    message: 'Có đợt không còn chờ lập bảng kê (đề nghị đã chi xong, bị trả lại hoặc đã hủy).',
                })
            }
            const usedLine = lines.find((line) => line.batchItems.length > 0)
            if (usedLine) {
                throw new BadRequestException(`TERM_PAYMENT_REQUEST_ALREADY_IN_BATCH:${usedLine.plan.paymentRequest.requestNo}`)
            }
            // Một bảng kê gửi một ngân hàng. Tài khoản trong kế hoạch chỉ là dự kiến: chọn tài khoản chi cho bảng
            // kê thì dùng tài khoản đó; không chọn thì các đợt phải cùng tài khoản dự kiến.
            const lineAccountIds = [...new Set(lines.map((line) => line.bankAccountId))]
            if (!dto.bankAccountId && lineAccountIds.length > 1) {
                throw new BadRequestException({
                    code: 'TERM_PAYMENT_BATCH_ACCOUNT_MISMATCH',
                    message: 'Các đợt dự kiến chi từ nhiều tài khoản: chọn tài khoản chi cho bảng kê.',
                })
            }
            const bankAccountId = dto.bankAccountId ?? lineAccountIds[0] ?? null

            const total =
                requests.reduce((sum, x) => sum + Number(remainingOf(x)), 0) + lines.reduce((sum, x) => sum + Number(x.amountVnd || 0), 0)
            const batchNo = await this.generateBatchNo(tx, batchDate)

            const batch = await tx.termPaymentBatch.create({
                data: {
                    batchNo,
                    batchDate,
                    bankAccountId,
                    totalAmountVnd: new Prisma.Decimal(total),
                    itemCount: requests.length + lines.length,
                    status: TermPaymentBatchStatus.DRAFT,
                    note: dto.note?.trim() || null,
                    items: {
                        create: [
                            ...lines.map((line) => {
                                const request = line.plan.paymentRequest
                                const supplierName = request.supplierName || request.purchaseOrder.supplier?.name || ''
                                const lineNo = line.plan.lines.findIndex((item) => item.id === line.id) + 1
                                return {
                                    paymentRequestId: request.id,
                                    planLineId: line.id,
                                    purchaseOrderId: request.purchaseOrderId,
                                    supplierName,
                                    amountVnd: line.amountVnd,
                                    paidAmountVnd: new Prisma.Decimal(0),
                                    beneficiaryName: line.beneficiaryAccountName || supplierName || null,
                                    beneficiaryBankAccount: line.beneficiaryAccountNo,
                                    beneficiaryBankName: line.beneficiaryBankName,
                                    transferContent: `${request.content || `Thanh toán ${request.requestNo}`} - đợt ${lineNo}/${line.plan.lines.length}`,
                                    status: TermPaymentBatchItemStatus.PENDING,
                                }
                            }),
                            ...requests.map((request) => ({
                                paymentRequestId: request.id,
                                purchaseOrderId: request.purchaseOrderId,
                                supplierName: request.supplierName || request.purchaseOrder.supplier?.name || '',
                                amountVnd: remainingOf(request),
                                paidAmountVnd: new Prisma.Decimal(0),
                                beneficiaryName: request.beneficiaryAccountName || request.supplierName || request.purchaseOrder.supplier?.name || null,
                                beneficiaryBankAccount: request.beneficiaryAccountNo,
                                beneficiaryBankName: request.beneficiaryBankName,
                                transferContent: request.content || `Thanh toán ${request.requestNo}`,
                                status: TermPaymentBatchItemStatus.PENDING,
                            })),
                        ],
                    },
                },
                include: {
                    items: true,
                    files: true,
                    bankAccount: true,
                },
            })

            // Đề nghị giữ trạng thái chờ chi / chi một phần — tiến độ nằm ở dòng bảng kê. Chỉ đề nghị kiểu cũ
            // (nháp / đã gửi) mới chuyển sang IN_BATCH như trước.
            if (requestIds.length) {
                await tx.purchaseTermPaymentRequest.updateMany({
                    where: { id: { in: requestIds }, status: { in: LEGACY_OPEN_REQUEST } },
                    data: { status: TermPaymentRequestStatus.IN_BATCH },
                })
            }

            return batch
        })
    }

    async listBatches(query: QueryTermPaymentBatchesDto) {
        const page = Number(query.page || 1)
        const pageSize = Number(query.pageSize || 20)
        const skip = (page - 1) * pageSize

        const where: Prisma.TermPaymentBatchWhereInput = {
            ...(query.status ? { status: query.status } : {}),
            ...(query.bankAccountId ? { bankAccountId: query.bankAccountId } : {}),
            ...(query.keyword?.trim()
                ? {
                      OR: [
                          { batchNo: { contains: query.keyword.trim(), mode: 'insensitive' } },
                          { note: { contains: query.keyword.trim(), mode: 'insensitive' } },
                          { items: { some: { supplierName: { contains: query.keyword.trim(), mode: 'insensitive' } } } },
                      ],
                  }
                : {}),
        }

        const [items, total] = await this.prisma.$transaction([
            this.prisma.termPaymentBatch.findMany({
                where,
                skip,
                take: pageSize,
                orderBy: [{ batchDate: 'desc' }, { createdAt: 'desc' }],
                include: {
                    bankAccount: true,
                    // Mã đơn của từng dòng: màn ngân hàng tra bảng kê theo đơn hàng.
                    items: { include: { purchaseOrder: { select: { orderNo: true } } } },
                    files: true,
                },
            }),
            this.prisma.termPaymentBatch.count({ where }),
        ])

        return {
            items,
            total,
            page,
            pageSize,
        }
    }

    async detail(id: string) {
        const batch = await this.prisma.termPaymentBatch.findUnique({
            where: { id },
            include: {
                bankAccount: true,
                files: true,
                items: {
                    include: {
                        paymentRequest: true,
                        purchaseOrder: {
                            include: {
                                supplier: true,
                            },
                        },
                        bankTransaction: true,
                    },
                    orderBy: { createdAt: 'asc' },
                },
            },
        })

        if (!batch) throw new NotFoundException('TERM_PAYMENT_BATCH_NOT_FOUND')
        return batch
    }

    async markSent(id: string) {
        const batch = await this.prisma.termPaymentBatch.findUnique({
            where: { id },
            include: { items: true },
        })
        if (!batch) throw new NotFoundException('TERM_PAYMENT_BATCH_NOT_FOUND')
        if (batch.status === TermPaymentBatchStatus.CANCELLED) throw new BadRequestException('TERM_PAYMENT_BATCH_CANCELLED')
        // Bảng kê đã có dòng chi thì không "gửi" lại: gửi lại sẽ kéo trạng thái đã chi về "đã gửi".
        if (batch.status === TermPaymentBatchStatus.PAID || batch.status === TermPaymentBatchStatus.PARTIALLY_PAID) {
            throw new BadRequestException({ code: 'TERM_PAYMENT_BATCH_ALREADY_PAID', message: 'Bảng kê đã có dòng chi, không gửi lại được.' })
        }

        return this.prisma.$transaction(async (tx) => {
            await tx.termPaymentBatchItem.updateMany({
                where: {
                    batchId: id,
                    status: TermPaymentBatchItemStatus.PENDING,
                },
                data: {
                    status: TermPaymentBatchItemStatus.SENT,
                },
            })

            await tx.termPaymentBatch.update({
                where: { id },
                data: {
                    status: TermPaymentBatchStatus.SENT_TO_BANK,
                },
            })

            // Chỉ đề nghị kiểu cũ (dòng không gắn đợt) mới mang trạng thái "đã gửi ngân hàng".
            const paymentRequestIds = batch.items.filter((item) => !item.planLineId).map((item) => item.paymentRequestId)
            await tx.purchaseTermPaymentRequest.updateMany({
                where: { id: { in: paymentRequestIds }, status: TermPaymentRequestStatus.IN_BATCH },
                data: {
                    status: TermPaymentRequestStatus.SENT_TO_BANK,
                },
            })

            await this.resolveProcessWork(tx, [...new Set(batch.items.map((item) => item.paymentRequestId))])

            return tx.termPaymentBatch.findUniqueOrThrow({
                where: { id },
                include: {
                    bankAccount: true,
                    items: true,
                    files: true,
                },
            })
        })
    }

    /**
     * Việc "Chi tiền" của ngân hàng (giao khi giám đốc duyệt) xong khi mọi đợt của đề nghị đã nằm trong
     * bảng kê đã gửi ngân hàng; đề nghị kiểu cũ không có kế hoạch thì xong khi dòng của nó đã gửi.
     */
    private async resolveProcessWork(tx: Prisma.TransactionClient, paymentRequestIds: string[]) {
        for (const paymentRequestId of paymentRequestIds) {
            const [request, lines, items] = await Promise.all([
                tx.purchaseTermPaymentRequest.findUnique({ where: { id: paymentRequestId }, select: { status: true } }),
                tx.paymentRequestPlanLine.findMany({ where: { plan: { paymentRequestId } }, select: { id: true } }),
                tx.termPaymentBatchItem.findMany({
                    where: {
                        paymentRequestId,
                        status: { in: [TermPaymentBatchItemStatus.SENT, TermPaymentBatchItemStatus.PARTIALLY_PAID, TermPaymentBatchItemStatus.PAID] },
                    },
                    select: { planLineId: true },
                }),
            ])
            const sentLines = new Set(items.map((item) => item.planLineId))
            // Đã chi đủ thì xong cả việc lập / duyệt kế hoạch: khoản này không còn trong dòng tiền sắp chi.
            const paidOut = request?.status === TermPaymentRequestStatus.PAID
            const done = paidOut || (lines.length ? lines.every((line) => sentLines.has(line.id)) : items.length > 0)
            if (!done) continue
            await this.notificationOutbox.emit(
                {
                    eventType: PURCHASE_NOTIFICATION_EVENTS.PAYMENT_SENT_TO_BANK,
                    aggregateType: 'COMMERCIAL_PURCHASE_PAYMENT',
                    aggregateId: paymentRequestId,
                    dedupeKey: `${PURCHASE_NOTIFICATION_EVENTS.PAYMENT_SENT_TO_BANK}:${paymentRequestId}:${items.length}:${paidOut ? 'paid' : 'sent'}`,
                    payload: {
                        silent: true,
                        workItemSourceType: 'COMMERCIAL_PURCHASE_PAYMENT',
                        workItemSourceId: paymentRequestId,
                        resolvedActions: paidOut ? ['PROCESS_PURCHASE_PAYMENT', 'PLAN_PURCHASE_PAYMENT', 'REVIEW_PURCHASE_PAYMENT'] : ['PROCESS_PURCHASE_PAYMENT'],
                    },
                },
                tx,
            )
        }
    }

    async uploadFile(id: string, file: Express.Multer.File, dto: UploadTermPaymentBatchFileDto) {
        const batch = await this.prisma.termPaymentBatch.findUnique({
            where: { id },
        })
        if (!batch) throw new NotFoundException('TERM_PAYMENT_BATCH_NOT_FOUND')
        if (!file) throw new BadRequestException('FILE_REQUIRED')

        const fileType = dto.fileType ?? TermPaymentBatchFileType.OTHER
        if (fileType !== TermPaymentBatchFileType.EXPORTED_LIST && fileType !== TermPaymentBatchFileType.UNC) {
            throw new BadRequestException('TERM_PAYMENT_BATCH_FILE_TYPE_NOT_ALLOWED')
        }

        const existingFiles = await this.prisma.termPaymentBatchFile.findMany({
            where: { batchId: id },
            orderBy: { createdAt: 'asc' },
        })

        const checksum = this.fileChecksum(file)
        const sameFile = checksum ? existingFiles.find((item) => item.fileChecksum === checksum) : null
        if (sameFile) {
            return sameFile
        }

        const sameType = existingFiles.find((item) => item.fileType === fileType)
        const uncFileCount = existingFiles.filter((item) => item.fileType === TermPaymentBatchFileType.UNC).length
        if (fileType === TermPaymentBatchFileType.UNC && uncFileCount >= 3) {
            throw new BadRequestException('TERM_PAYMENT_BATCH_MAX_3_UNC_FILES')
        }

        const saved = this.uploadService.saveLocal(file, 'term-payment-batches')
        const data = {
            fileType,
            fileName: saved.originalName,
            fileUrl: saved.url,
            fileChecksum: saved.checksum ?? checksum,
            mimeType: saved.mimeType,
            sizeBytes: saved.sizeBytes,
            note: dto.note?.trim() || null,
        }

        if (fileType === TermPaymentBatchFileType.EXPORTED_LIST && sameType) {
            const updated = await this.prisma.termPaymentBatchFile.update({
                where: { id: sameType.id },
                data,
            })
            await this.uploadService.deleteByUrls([sameType.fileUrl])
            return updated
        }

        return this.prisma.termPaymentBatchFile.create({
            data: {
                batchId: id,
                ...data,
            },
        })
    }

    async matchItem(batchId: string, itemId: string, dto: MatchTermPaymentBatchItemDto) {
        const item = await this.prisma.termPaymentBatchItem.findFirst({
            where: {
                id: itemId,
                batchId,
                status: {
                    notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED],
                },
            },
            include: {
                paymentRequest: true,
            },
        })
        if (!item) throw new NotFoundException('TERM_PAYMENT_BATCH_ITEM_NOT_FOUND')
        if (item.status === TermPaymentBatchItemStatus.PAID) throw new BadRequestException('TERM_PAYMENT_BATCH_ITEM_ALREADY_PAID')

        // Sao kê đã có tiền ra là bằng chứng chi; UNC chỉ còn là chứng từ nhắc bổ sung, không chặn khớp.

        const txn = await this.prisma.bankTransaction.findUnique({
            where: { id: dto.bankTransactionId },
        })
        if (!txn) throw new BadRequestException('BANK_TRANSACTION_NOT_FOUND')
        if (txn.direction !== BankTxnDirection.OUT) throw new BadRequestException('ONLY_OUT_TRANSACTION_SUPPORTED')
        if (txn.reconciliationStatus === BankTxnReconciliationStatus.IGNORED) throw new BadRequestException('BANK_TRANSACTION_IGNORED')

        // Một dòng sao kê chỉ ghép một lần cho cùng một dòng bảng kê; ghép cho dòng khác (lệnh gộp) thì được.
        const usedTxn = await this.prisma.purchaseTermBankInstruction.findFirst({
            where: {
                bankTransactionId: dto.bankTransactionId,
                batchItemId: itemId,
                status: {
                    not: TermBankInstructionStatus.CANCELLED,
                },
            },
            select: { id: true },
        })
        if (usedTxn) throw new BadRequestException('BANK_TRANSACTION_ALREADY_USED_FOR_TERM_PAYMENT')

        const batch = await this.prisma.termPaymentBatch.findUnique({ where: { id: batchId }, select: { bankAccountId: true, status: true } })
        if (batch?.status === TermPaymentBatchStatus.CANCELLED) throw new BadRequestException('TERM_PAYMENT_BATCH_CANCELLED')
        if (batch?.bankAccountId && batch.bankAccountId !== txn.bankAccountId) {
            throw new BadRequestException({
                code: 'TERM_PAYMENT_BATCH_ACCOUNT_MISMATCH',
                message: 'Dòng sao kê không thuộc tài khoản chuyển của bảng kê.',
            })
        }

        return this.prisma.$transaction(async (tx) => {
            // Cùng khóa với ghép Mua TM / chi khác; kiểm tra lại trong khóa để hai người không ghép cùng một dòng.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'bank:' + dto.bankTransactionId}))`
            const txnRemaining = Number(txn.amount || 0) - Number(await this.commercialReconciliation.matchedAmountOf(tx, dto.bankTransactionId))
            if (txnRemaining <= 0.0001) throw new BadRequestException('BANK_TRANSACTION_ALREADY_MATCHED')

            const matchedAggregate = await tx.purchaseTermBankInstruction.aggregate({
                where: {
                    ...this.instructionScope(item),
                    bankTransactionId: {
                        not: null,
                    },
                    status: {
                        not: TermBankInstructionStatus.CANCELLED,
                    },
                },
                _sum: {
                    amountVnd: true,
                },
            })

            const requiredAmount = Number(item.amountVnd || 0)
            const previousMatchedAmount = Number(matchedAggregate._sum.amountVnd || 0)
            const remainingAmount = Math.max(requiredAmount - previousMatchedAmount, 0)
            if (remainingAmount <= 0) {
                throw new BadRequestException('TERM_PAYMENT_REQUEST_ALREADY_MATCHED')
            }

            const matchedAmount = dto.paidAmountVnd ?? Math.min(txnRemaining, remainingAmount)
            if (matchedAmount <= 0) {
                throw new BadRequestException('TERM_PAYMENT_AMOUNT_INVALID')
            }
            if (matchedAmount > txnRemaining + 0.0001 || matchedAmount > remainingAmount + 0.0001) {
                throw new BadRequestException({
                    code: 'TERM_PAYMENT_AMOUNT_INVALID',
                    message: 'Số tiền ghép vượt số tiền của dòng sao kê hoặc phần còn phải trả của dòng bảng kê.',
                })
            }
            const coversTransaction = matchedAmount + 0.0001 >= txnRemaining

            await tx.purchaseTermBankInstruction.create({
                data: {
                    purchaseOrderId: item.purchaseOrderId,
                    paymentRequestId: item.paymentRequestId,
                    batchItemId: item.id,
                    bankTransactionId: dto.bankTransactionId,
                    instructionNo: txn.externalRef ?? null,
                    instructionDate: txn.txnDate,
                    amountVnd: new Prisma.Decimal(matchedAmount),
                    beneficiaryName: item.beneficiaryName,
                    beneficiaryBankAccount: item.beneficiaryBankAccount,
                    beneficiaryBankName: item.beneficiaryBankName,
                    content: item.transferContent,
                    status: TermBankInstructionStatus.SENT,
                    note: dto.note?.trim() || null,
                },
            })

            const updated = await tx.termPaymentBatchItem.update({
                where: { id: itemId },
                data: {
                    bankTransactionId: dto.bankTransactionId,
                    status: item.status === TermPaymentBatchItemStatus.PENDING ? TermPaymentBatchItemStatus.SENT : item.status,
                    note: dto.note?.trim() || item.note,
                },
            })

            // Ghép chưa hết số tiền của dòng sao kê thì để "ghép một phần", phần còn lại vẫn ghép tiếp được.
            await tx.bankTransaction.update({
                where: { id: dto.bankTransactionId },
                data: {
                    matchStatus: coversTransaction ? BankTxnMatchStatus.MANUAL_MATCHED : BankTxnMatchStatus.PARTIAL_MATCHED,
                    reconciliationStatus: coversTransaction ? BankTxnReconciliationStatus.ALLOCATED : BankTxnReconciliationStatus.PARTIALLY_ALLOCATED,
                },
            })

            await this.refreshBatchStatus(tx, batchId)

            return updated
        })
    }

    async confirmItemPaid(batchId: string, itemId: string) {
        const item = await this.prisma.termPaymentBatchItem.findFirst({
            where: {
                id: itemId,
                batchId,
                status: {
                    notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED],
                },
            },
            include: {
                paymentRequest: true,
            },
        })
        if (!item) throw new NotFoundException('TERM_PAYMENT_BATCH_ITEM_NOT_FOUND')
        if (item.status === TermPaymentBatchItemStatus.PAID) throw new BadRequestException('TERM_PAYMENT_BATCH_ITEM_ALREADY_PAID')

        return this.prisma.$transaction(async (tx) => {
            const instructions = await tx.purchaseTermBankInstruction.findMany({
                where: {
                    ...this.instructionScope(item),
                    bankTransactionId: {
                        not: null,
                    },
                    status: {
                        in: [TermBankInstructionStatus.SENT, TermBankInstructionStatus.MATCHED],
                    },
                },
                select: {
                    id: true,
                    bankTransactionId: true,
                    amountVnd: true,
                },
            })

            if (!instructions.length) {
                throw new BadRequestException('TERM_PAYMENT_MATCHED_TRANSACTION_REQUIRED')
            }

            const totalPaidAmount = instructions.reduce((sum, instruction) => sum + Number(instruction.amountVnd || 0), 0)
            const requiredAmount = Number(item.amountVnd || 0)
            const nextStatus =
                totalPaidAmount + 0.0001 >= requiredAmount ? TermPaymentBatchItemStatus.PAID : TermPaymentBatchItemStatus.PARTIALLY_PAID

            await tx.purchaseTermBankInstruction.updateMany({
                where: {
                    id: {
                        in: instructions.map((instruction) => instruction.id),
                    },
                },
                data: {
                    status: TermBankInstructionStatus.MATCHED,
                },
            })

            const bankTransactionIds = instructions.map((instruction) => instruction.bankTransactionId).filter((id): id is string => !!id)
            if (bankTransactionIds.length) {
                await tx.bankTransaction.updateMany({
                    where: {
                        id: {
                            in: bankTransactionIds,
                        },
                    },
                    // Trạng thái ghép đủ / ghép một phần đã đặt lúc ghép; ở đây chỉ xác nhận.
                    data: {
                        isConfirmed: true,
                        confirmedAt: new Date(),
                    },
                })
            }

            const updated = await tx.termPaymentBatchItem.update({
                where: { id: itemId },
                data: {
                    paidAmountVnd: new Prisma.Decimal(totalPaidAmount),
                    status: nextStatus,
                },
            })

            if (item.planLineId) {
                // Đề nghị chia đợt: cập nhật đợt này, và đề nghị chỉ "đã thanh toán" khi mọi đợt đã chi xong.
                await tx.paymentRequestPlanLine.update({
                    where: { id: item.planLineId },
                    data: {
                        status: nextStatus === TermPaymentBatchItemStatus.PAID ? PaymentPlanLineStatus.PAID : PaymentPlanLineStatus.PARTIALLY_PAID,
                    },
                })
                const unpaidLines = await tx.paymentRequestPlanLine.count({
                    where: { plan: { paymentRequestId: item.paymentRequestId }, status: { not: PaymentPlanLineStatus.PAID } },
                })
                // Kế hoạch đang được điều chỉnh (đề nghị chờ lập kế hoạch / chờ duyệt) thì giữ nguyên trạng
                // thái đề nghị; khi duyệt lại, trạng thái được tính từ số đã chi.
                await tx.purchaseTermPaymentRequest.updateMany({
                    where: {
                        id: item.paymentRequestId,
                        status: { in: PAYABLE_REQUEST_STATUSES },
                    },
                    data: { status: unpaidLines === 0 ? TermPaymentRequestStatus.PAID : TermPaymentRequestStatus.PARTIALLY_PAID },
                })
            } else {
                await tx.purchaseTermPaymentRequest.update({
                    where: { id: item.paymentRequestId },
                    data: {
                        status:
                            nextStatus === TermPaymentBatchItemStatus.PAID
                                ? TermPaymentRequestStatus.PAID
                                : TermPaymentRequestStatus.PARTIALLY_PAID,
                    },
                })
            }

            await this.refreshBatchStatus(tx, batchId)
            // Khớp sao kê thẳng cho đợt chưa kịp gửi bảng kê: tiền đã đi thì việc "Chi tiền" cũng xong.
            await this.resolveProcessWork(tx, [item.paymentRequestId])

            return updated
        })
    }

    /**
     * Gỡ ghép sao kê của một dòng bảng kê (ghép nhầm dòng, hoặc xác nhận đã chi nhầm): hủy các lệnh
     * ghép, trả dòng sao kê về hàng đợi, trả dòng bảng kê / đợt / đề nghị về trạng thái chưa chi.
     */
    async unmatchItem(batchId: string, itemId: string, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const item = await tx.termPaymentBatchItem.findFirst({
                where: { id: itemId, batchId, status: { notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED] } },
            })
            if (!item) throw new NotFoundException('TERM_PAYMENT_BATCH_ITEM_NOT_FOUND')
            const instructions = await tx.purchaseTermBankInstruction.findMany({
                where: {
                    ...this.instructionScope(item),
                    bankTransactionId: { not: null },
                    status: { not: TermBankInstructionStatus.CANCELLED },
                },
                select: { id: true, bankTransactionId: true, amountVnd: true },
            })
            if (!instructions.length) {
                throw new BadRequestException({ code: 'TERM_PAYMENT_BATCH_ITEM_NOT_MATCHED', message: 'Dòng này chưa ghép với sao kê.' })
            }
            const transactionIds = [...new Set(instructions.map((row) => row.bankTransactionId).filter((id): id is string => !!id))].sort()
            for (const id of transactionIds) {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'bank:' + id}))`
            }

            await tx.purchaseTermBankInstruction.updateMany({
                where: { id: { in: instructions.map((row) => row.id) } },
                data: { status: TermBankInstructionStatus.CANCELLED },
            })
            for (const id of transactionIds) {
                // Dòng sao kê có thể còn ghép với hồ sơ chi khác: chỉ về "chưa ghép" khi không còn gì.
                const matched = await this.commercialReconciliation.matchedAmountOf(tx, id)
                await tx.bankTransaction.update({
                    where: { id },
                    data: matched.isZero()
                        ? {
                              matchStatus: BankTxnMatchStatus.UNMATCHED,
                              reconciliationStatus: BankTxnReconciliationStatus.PENDING,
                              isConfirmed: false,
                              confirmedAt: null,
                              confirmedBy: null,
                          }
                        : {
                              matchStatus: BankTxnMatchStatus.PARTIAL_MATCHED,
                              reconciliationStatus: BankTxnReconciliationStatus.PARTIALLY_ALLOCATED,
                          },
                })
            }

            const updated = await tx.termPaymentBatchItem.update({
                where: { id: item.id },
                data: {
                    bankTransactionId: null,
                    paidAmountVnd: new Prisma.Decimal(0),
                    status: item.status === TermPaymentBatchItemStatus.PENDING ? TermPaymentBatchItemStatus.PENDING : TermPaymentBatchItemStatus.SENT,
                },
            })

            const paidStatuses: TermPaymentRequestStatus[] = [TermPaymentRequestStatus.PAID, TermPaymentRequestStatus.PARTIALLY_PAID]
            if (item.planLineId) {
                await tx.paymentRequestPlanLine.update({ where: { id: item.planLineId }, data: { status: PaymentPlanLineStatus.PLANNED } })
                const paidLines = await tx.paymentRequestPlanLine.count({
                    where: { plan: { paymentRequestId: item.paymentRequestId }, status: { not: PaymentPlanLineStatus.PLANNED } },
                })
                await tx.purchaseTermPaymentRequest.updateMany({
                    where: { id: item.paymentRequestId, status: { in: paidStatuses } },
                    data: { status: paidLines ? TermPaymentRequestStatus.PARTIALLY_PAID : TermPaymentRequestStatus.APPROVED },
                })
            } else {
                await tx.purchaseTermPaymentRequest.updateMany({
                    where: { id: item.paymentRequestId, status: { in: paidStatuses } },
                    data: { status: TermPaymentRequestStatus.SENT_TO_BANK },
                })
            }

            const batchRef = await tx.termPaymentBatch.findUnique({ where: { id: batchId }, select: { batchNo: true } })
            await recordAudit(tx, {
                entityType: 'TERM_PAYMENT_BATCH',
                action: 'TERM_PAYMENT_BATCH_ITEM_UNMATCHED',
                entityId: batchId,
                entityCode: batchRef?.batchNo ?? null,
                actorId,
                summary: auditLine(`Đã chi ${auditMoney(item.paidAmountVnd)}`, instructions.length > 0 && `${instructions.length} dòng sao kê được gỡ`),
                detail: {
                    itemId: item.id,
                    status: item.status,
                    paidAmountVnd: item.paidAmountVnd.toString(),
                    instructions: instructions.map((row) => ({ bankTransactionId: row.bankTransactionId, amountVnd: row.amountVnd.toString() })),
                },
                request: { method: 'POST', path: `/banking/term-payment-batches/${batchId}/items/${itemId}/unmatch` },
            })
            await this.refreshBatchStatus(tx, batchId)
            return updated
        })
    }

    /** Hủy bảng kê chưa có dòng nào ghép sao kê / đã chi; các đợt và đề nghị quay lại danh sách chờ lập bảng kê. */
    async cancelBatch(id: string, actorId?: string | null) {
        return this.prisma.$transaction(async (tx) => {
            const batch = await tx.termPaymentBatch.findUnique({ where: { id }, include: { items: true } })
            if (!batch) throw new NotFoundException('TERM_PAYMENT_BATCH_NOT_FOUND')
            if (batch.status === TermPaymentBatchStatus.CANCELLED) throw new BadRequestException('TERM_PAYMENT_BATCH_CANCELLED')
            const active = batch.items.filter((item) => item.status !== TermPaymentBatchItemStatus.CANCELLED && item.status !== TermPaymentBatchItemStatus.FAILED)
            const touched = active.some(
                (item) =>
                    item.bankTransactionId ||
                    item.status === TermPaymentBatchItemStatus.PAID ||
                    item.status === TermPaymentBatchItemStatus.PARTIALLY_PAID,
            )
            if (touched) {
                throw new BadRequestException({
                    code: 'TERM_PAYMENT_BATCH_HAS_MATCHED_ITEMS',
                    message: 'Bảng kê có dòng đã ghép sao kê hoặc đã chi. Hãy gỡ ghép các dòng đó trước khi hủy bảng kê.',
                })
            }

            await tx.termPaymentBatchItem.updateMany({
                where: { id: { in: active.map((item) => item.id) } },
                data: { status: TermPaymentBatchItemStatus.CANCELLED },
            })
            // Đề nghị kiểu cũ (dòng không gắn đợt) quay về chờ lập bảng kê; đề nghị chia đợt không đổi trạng thái.
            await tx.purchaseTermPaymentRequest.updateMany({
                where: {
                    id: { in: active.filter((item) => !item.planLineId).map((item) => item.paymentRequestId) },
                    status: { in: [TermPaymentRequestStatus.IN_BATCH, TermPaymentRequestStatus.SENT_TO_BANK] },
                },
                data: { status: TermPaymentRequestStatus.SUBMITTED },
            })
            await recordAudit(tx, {
                entityType: 'TERM_PAYMENT_BATCH',
                action: 'TERM_PAYMENT_BATCH_CANCELLED',
                entityId: batch.id,
                entityCode: batch.batchNo,
                actorId,
                summary: auditLine(`${active.length} dòng`, auditMoney(batch.totalAmountVnd)),
                detail: { status: batch.status, itemCount: active.length, totalAmountVnd: batch.totalAmountVnd.toString() },
                request: { method: 'POST', path: `/banking/term-payment-batches/${id}/cancel` },
            })
            return tx.termPaymentBatch.update({
                where: { id },
                data: { status: TermPaymentBatchStatus.CANCELLED, itemCount: 0, totalAmountVnd: new Prisma.Decimal(0) },
            })
        })
    }
}
