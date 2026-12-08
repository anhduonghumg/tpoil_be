import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { GeneralPaymentRequestCategory, GeneralPaymentRequestStatus, Prisma } from '@prisma/client'
import dayjs from 'dayjs'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationOutboxService } from 'src/modules/notifications/notification-outbox.service'
import { notifyInsurancePayment } from 'src/modules/notifications/insurance-payment-notify'
import { recordAudit, auditLine, auditMoney } from 'src/audit/audit-record'
import {
    CARGO_INSURANCE_TEMPLATE_CODE,
    DEFAULT_CARGO_INSURANCE_TEMPLATE,
    INSURANCE_PAYMENT_SOURCE,
    INSURANCE_TEMPLATE_VARIABLES,
    PaymentPrintContent,
    fillTemplate,
    normalizePrintContent,
    normalizeTemplate,
    printTotal,
} from './insurance-payment-template'
import { SaveInsurancePaymentRequestDto } from './insurance-payment.dto'

/** Đề nghị còn hiệu lực: một dòng bảo hiểm chỉ có một đề nghị như vậy. */
const ACTIVE_STATUSES: GeneralPaymentRequestStatus[] = [
    GeneralPaymentRequestStatus.PENDING_APPROVAL,
    GeneralPaymentRequestStatus.REJECTED,
    GeneralPaymentRequestStatus.APPROVED,
    GeneralPaymentRequestStatus.BANK_VERIFIED,
    GeneralPaymentRequestStatus.BANK_RETURNED,
    GeneralPaymentRequestStatus.PARTIALLY_PAID,
    GeneralPaymentRequestStatus.PAID,
]
/** Còn sửa được câu chữ / số tiền: chưa duyệt hoặc đã bị trả về. */
const EDITABLE_STATUSES: GeneralPaymentRequestStatus[] = [
    GeneralPaymentRequestStatus.PENDING_APPROVAL,
    GeneralPaymentRequestStatus.REJECTED,
    GeneralPaymentRequestStatus.BANK_RETURNED,
]

const INSURANCE_INCLUDE = {
    insuranceCompany: {
        select: {
            id: true,
            code: true,
            name: true,
            taxCode: true,
            bankAccounts: { where: { isActive: true }, orderBy: [{ isDefault: 'desc' as const }, { createdAt: 'asc' as const }] },
        },
    },
    charterOrder: {
        select: {
            id: true,
            charterOrderNo: true,
            cargoName: true,
            loadingPort: true,
            dischargePort: true,
            product: { select: { name: true } },
            vessel: { select: { name: true } },
            purchaseOrder: { select: { orderNo: true } },
        },
    },
} satisfies Prisma.ShipCharterInsuranceInclude

type InsuranceRow = Prisma.ShipCharterInsuranceGetPayload<{ include: typeof INSURANCE_INCLUDE }>

const money = (value: Prisma.Decimal | number | string | null | undefined) => Math.round(Number(value ?? 0))

@Injectable()
export class InsurancePaymentsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly notificationOutbox: NotificationOutboxService,
    ) {}

    // ---------- Mẫu in ----------

    async template() {
        const row = await this.prisma.paymentRequestPrintTemplate.findUnique({ where: { code: CARGO_INSURANCE_TEMPLATE_CODE } })
        return {
            code: CARGO_INSURANCE_TEMPLATE_CODE,
            name: row?.name ?? 'Đề nghị thanh toán phí bảo hiểm hàng hóa',
            content: normalizeTemplate(row?.content ?? DEFAULT_CARGO_INSURANCE_TEMPLATE),
            variables: INSURANCE_TEMPLATE_VARIABLES,
            updatedAt: row?.updatedAt ?? null,
        }
    }

    async saveTemplate(content: Record<string, unknown>, actorId?: string | null) {
        const normalized = normalizeTemplate(content) as unknown as Prisma.InputJsonObject
        await this.prisma.paymentRequestPrintTemplate.upsert({
            where: { code: CARGO_INSURANCE_TEMPLATE_CODE },
            create: { code: CARGO_INSURANCE_TEMPLATE_CODE, name: 'Đề nghị thanh toán phí bảo hiểm hàng hóa', content: normalized, updatedById: actorId ?? null },
            update: { content: normalized, updatedById: actorId ?? null },
        })
        return this.template()
    }

    // ---------- Lập đề nghị ----------

    /** Dữ liệu điền sẵn cho hộp "Đề nghị thanh toán": phiếu đang có (nếu có) hoặc bản mới theo mẫu. */
    async draft(insuranceId: string, actor: { id?: string | null; permissions?: string[] }) {
        const insurance = await this.loadInsurance(insuranceId)
        const existing = await this.activeRequestOf(insuranceId)
        const requester = await this.requesterOf(actor)
        const template = (await this.template()).content
        const vars = this.varsOf(insurance, existing?.requesterName ?? requester.name)
        const premium = money(insurance.premiumAmount)
        const vat = money(insurance.vatAmount)
        const defaults: PaymentPrintContent = {
            title: fillTemplate(template.title, vars),
            place: fillTemplate(template.place, vars),
            recipients: template.recipients.map((line) => fillTemplate(line, vars)),
            summary: fillTemplate(template.summary, vars),
            lines: [
                {
                    content: fillTemplate(template.lineContent, vars),
                    qty: null,
                    unitPrice: null,
                    amount: premium,
                    vatAmount: vat,
                    total: premium + vat,
                    note: fillTemplate(template.lineNote, vars),
                },
            ],
            commitment: fillTemplate(template.commitment, vars),
            signers: template.signers.map((signer) => ({ title: fillTemplate(signer.title, vars), name: fillTemplate(signer.name, vars) })),
        }
        const account = insurance.insuranceCompany.bankAccounts[0]
        return {
            insurance: this.insuranceSummary(insurance),
            accounts: insurance.insuranceCompany.bankAccounts.map((item) => ({
                id: item.id,
                accountNo: item.accountNo,
                accountName: item.accountName,
                bankName: item.bankName,
                isDefault: item.isDefault,
            })),
            request: existing ? this.requestView(existing, defaults) : null,
            defaults: {
                requestDate: dayjs().format('YYYY-MM-DD'),
                paymentDeadline: null,
                requesterName: requester.name,
                requesterDepartment: requester.department,
                beneficiaryName: account?.accountName || insurance.insuranceCompany.name,
                beneficiaryAccountNo: account?.accountNo ?? null,
                beneficiaryAccountName: account?.accountName ?? null,
                beneficiaryBankName: account?.bankName ?? null,
                invoiceNo: null,
                note: null,
                printContent: defaults,
            },
        }
    }

    async create(insuranceId: string, dto: SaveInsurancePaymentRequestDto, actorId?: string | null) {
        const insurance = await this.loadInsurance(insuranceId)
        if (insurance.status === 'CANCELLED') throw new BadRequestException('Dòng bảo hiểm đã hủy, không lập đề nghị thanh toán được.')
        const fallback = (await this.draft(insuranceId, { id: actorId })).defaults.printContent
        const printContent = normalizePrintContent(dto.printContent, fallback)
        const amount = this.checkedAmount(insurance, printContent)

        const created = await this.prisma.$transaction(async (tx) => {
            // Hai người cùng bấm lập cho một dòng bảo hiểm phải nối đuôi nhau, không thì sinh hai đề nghị.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'insurance-payment:' + insuranceId}))`
            const active = await tx.generalPaymentRequest.findFirst({
                where: { sourceType: INSURANCE_PAYMENT_SOURCE, sourceId: insuranceId, status: { in: ACTIVE_STATUSES } },
                select: { requestNo: true },
            })
            if (active) throw new BadRequestException(`Dòng bảo hiểm này đã có đề nghị ${active.requestNo}. Mở đề nghị đó để sửa hoặc in.`)
            const period = dto.requestDate.slice(0, 7).replace('-', '')
            // Cùng dãy số với đề nghị chi khác (DNC-yyyymm-xxxxx) vì đi chung hàng đợi ngân hàng.
            const sequence = await tx.documentSequence.upsert({
                where: { moduleCode_period: { moduleCode: 'GENERAL_PAYMENT_REQUEST', period } },
                create: { moduleCode: 'GENERAL_PAYMENT_REQUEST', period, currentNo: 1 },
                update: { currentNo: { increment: 1 } },
                select: { currentNo: true },
            })
            const request = await tx.generalPaymentRequest.create({
                data: {
                    requestNo: `DNC-${period}-${String(sequence.currentNo).padStart(5, '0')}`,
                    requestDate: new Date(dto.requestDate),
                    category: GeneralPaymentRequestCategory.CARGO_INSURANCE,
                    ...this.requestFields(insurance, dto, printContent, amount),
                    createdById: actorId ?? null,
                    sourceType: INSURANCE_PAYMENT_SOURCE,
                    sourceId: insuranceId,
                },
            })
            await recordAudit(tx, {
                entityType: 'PAYMENT_REQUEST',
                action: 'INSURANCE_PAYMENT_REQUEST_CREATED',
                entityId: request.id,
                entityCode: request.requestNo,
                entityName: request.beneficiaryName,
                actorId,
                summary: auditLine(auditMoney(request.amountVnd), `Bảo hiểm ${insurance.policyNo || ''}`.trim()),
                detail: { insuranceId, amountVnd: request.amountVnd.toString() },
                request: { method: 'POST', path: `/operations/charter-insurances/${insuranceId}/payment-request` },
            })
            await notifyInsurancePayment(this.notificationOutbox, request, 'requested', { round: request.id }, tx)
            return request
        })
        return this.requestView(created, printContent)
    }

    /** Sửa đề nghị chưa duyệt; đề nghị bị từ chối / trả lại thì sửa xong gửi duyệt lại luôn. */
    async update(insuranceId: string, dto: SaveInsurancePaymentRequestDto, actorId?: string | null) {
        const insurance = await this.loadInsurance(insuranceId)
        const existing = await this.activeRequestOf(insuranceId)
        if (!existing) throw new NotFoundException('Dòng bảo hiểm chưa có đề nghị thanh toán.')
        if (!EDITABLE_STATUSES.includes(existing.status)) {
            throw new BadRequestException('Đề nghị đã được duyệt nên không sửa được nữa. Muốn đổi thì nhờ ngân hàng trả lại.')
        }
        const fallback = this.storedPrint(existing) ?? (await this.draft(insuranceId, { id: actorId })).defaults.printContent
        const printContent = normalizePrintContent(dto.printContent, fallback)
        const amount = this.checkedAmount(insurance, printContent)
        const resubmit = existing.status !== GeneralPaymentRequestStatus.PENDING_APPROVAL
        const updated = await this.prisma.$transaction(async (tx) => {
            const result = await tx.generalPaymentRequest.update({
                where: { id: existing.id, status: existing.status },
                data: {
                    requestDate: new Date(dto.requestDate),
                    ...this.requestFields(insurance, dto, printContent, amount),
                    ...(resubmit ? { status: GeneralPaymentRequestStatus.PENDING_APPROVAL, returnedReason: null } : {}),
                },
            })
            if (resubmit) await notifyInsurancePayment(this.notificationOutbox, result, 'requested', { round: result.updatedAt.toISOString() }, tx)
            return result
        })
        return this.requestView(updated, printContent)
    }

    /**
     * Người lập (mua hàng / vận hành) hủy đề nghị khi chưa được duyệt. Đã duyệt thì không hủy ở đây:
     * ngân hàng trả lại hồ sơ trước, khi đó người lập sửa hoặc hủy.
     */
    async cancel(insuranceId: string, reason: string, actorId?: string | null) {
        const existing = await this.activeRequestOf(insuranceId)
        if (!existing) throw new NotFoundException('Dòng bảo hiểm chưa có đề nghị thanh toán.')
        if (!EDITABLE_STATUSES.includes(existing.status) || existing.payments.length) {
            throw new BadRequestException('Đề nghị đã được kế toán trưởng duyệt nên không hủy được. Nhờ ngân hàng trả lại hồ sơ trước.')
        }
        const text = reason?.trim()
        if (!text) throw new BadRequestException('Nhập lý do hủy.')
        return this.prisma.$transaction(async (tx) => {
            const cancelled = await tx.generalPaymentRequest.update({
                where: { id: existing.id, status: existing.status },
                data: { status: GeneralPaymentRequestStatus.CANCELLED, returnedReason: text },
            })
            await recordAudit(tx, {
                entityType: 'PAYMENT_REQUEST',
                action: 'GENERAL_PAYMENT_REQUEST_CANCELLED',
                entityId: cancelled.id,
                entityCode: cancelled.requestNo,
                entityName: cancelled.beneficiaryName,
                actorId,
                summary: auditLine(auditMoney(cancelled.amountVnd), `Lý do: ${text}`),
                detail: { insuranceId, status: existing.status, reason: text },
                request: { method: 'POST', path: `/operations/charter-insurances/${insuranceId}/payment-request/cancel` },
            })
            await notifyInsurancePayment(this.notificationOutbox, cancelled, 'cancelled', {}, tx)
            return { id: cancelled.id, status: cancelled.status }
        })
    }

    /** Trạng thái thanh toán của từng dòng bảo hiểm, để hiện cột "Thanh toán". */
    async paymentsOf(insuranceIds: string[]) {
        if (!insuranceIds.length) return new Map<string, ReturnType<InsurancePaymentsService['paymentSummary']>>()
        const requests = await this.prisma.generalPaymentRequest.findMany({
            where: { sourceType: INSURANCE_PAYMENT_SOURCE, sourceId: { in: insuranceIds }, status: { in: ACTIVE_STATUSES } },
            include: { payments: { select: { amountVnd: true, proofFileUrl: true, reconciliations: { where: { reversedAt: null }, select: { id: true } } } } },
            orderBy: { createdAt: 'desc' },
        })
        const map = new Map<string, ReturnType<InsurancePaymentsService['paymentSummary']>>()
        for (const request of requests) if (request.sourceId && !map.has(request.sourceId)) map.set(request.sourceId, this.paymentSummary(request))
        return map
    }

    private paymentSummary(request: {
        id: string
        requestNo: string
        status: GeneralPaymentRequestStatus
        amountVnd: Prisma.Decimal
        approvalNote: string | null
        returnedReason: string | null
        payments: Array<{ amountVnd: Prisma.Decimal; proofFileUrl: string | null; reconciliations: Array<{ id: string }> }>
    }) {
        const paid = request.payments.reduce((sum, payment) => sum + Number(payment.amountVnd), 0)
        const reconciled = request.payments.length > 0 && request.payments.every((payment) => payment.reconciliations.length > 0)
        return {
            id: request.id,
            requestNo: request.requestNo,
            status: request.status,
            amountVnd: Number(request.amountVnd),
            paidAmountVnd: paid,
            reconciled,
            proofFileUrl: request.payments.find((payment) => payment.proofFileUrl)?.proofFileUrl ?? null,
            reason: request.status === GeneralPaymentRequestStatus.REJECTED ? request.approvalNote : request.status === GeneralPaymentRequestStatus.BANK_RETURNED ? request.returnedReason : null,
        }
    }

    // ---------- nội bộ ----------

    private async loadInsurance(id: string): Promise<InsuranceRow> {
        const insurance = await this.prisma.shipCharterInsurance.findUnique({ where: { id }, include: INSURANCE_INCLUDE })
        if (!insurance) throw new NotFoundException('Không tìm thấy dòng bảo hiểm.')
        return insurance
    }

    private activeRequestOf(insuranceId: string) {
        return this.prisma.generalPaymentRequest.findFirst({
            where: { sourceType: INSURANCE_PAYMENT_SOURCE, sourceId: insuranceId, status: { in: ACTIVE_STATUSES } },
            include: { payments: { select: { amountVnd: true, proofFileUrl: true, reconciliations: { where: { reversedAt: null }, select: { id: true } } } } },
            orderBy: { createdAt: 'desc' },
        })
    }

    private async requesterOf(actor: { id?: string | null; permissions?: string[] }) {
        const user = actor.id
            ? await this.prisma.user.findUnique({ where: { id: actor.id }, select: { name: true, username: true, employee: { select: { fullName: true } } } })
            : null
        const permissions = actor.permissions ?? []
        return {
            name: user?.employee?.fullName || user?.name || user?.username || '',
            department: permissions.includes('operations.charter.manage') ? 'Phòng vận hành' : 'Phòng mua hàng',
        }
    }

    private varsOf(insurance: InsuranceRow, requesterName: string): Record<string, string> {
        const order = insurance.charterOrder
        return {
            hang_hoa: order.product?.name || order.cargoName || '',
            tau: order.vessel?.name || '',
            ma_term: order.purchaseOrder?.orderNo || '',
            don_thue_tau: order.charterOrderNo,
            so_don_bh: insurance.policyNo || '',
            ngay_don_bh: insurance.policyDate ? dayjs(insurance.policyDate).format('DD/MM/YYYY') : '',
            cong_ty_bh: insurance.insuranceCompany.name,
            tuyen: [order.loadingPort, order.dischargePort].filter(Boolean).join(' → '),
            nguoi_de_nghi: requesterName,
        }
    }

    /** Tổng đề nghị = tổng các dòng; không được vượt phí + thuế của dòng bảo hiểm. */
    private checkedAmount(insurance: InsuranceRow, content: PaymentPrintContent) {
        const amount = printTotal(content)
        if (amount <= 0) throw new BadRequestException('Số tiền đề nghị phải lớn hơn 0.')
        const limit = money(insurance.premiumAmount) + money(insurance.vatAmount)
        if (amount > limit + 1) {
            throw new BadRequestException(`Tổng đề nghị ${amount.toLocaleString('vi-VN')} đ vượt phí bảo hiểm gồm thuế ${limit.toLocaleString('vi-VN')} đ.`)
        }
        return amount
    }

    private requestFields(insurance: InsuranceRow, dto: SaveInsurancePaymentRequestDto, printContent: PaymentPrintContent, amount: number) {
        return {
            beneficiaryName: dto.beneficiaryName.trim(),
            beneficiaryTaxCode: insurance.insuranceCompany.taxCode ?? null,
            beneficiaryAccountNo: dto.beneficiaryAccountNo?.trim() || null,
            beneficiaryAccountName: dto.beneficiaryAccountName?.trim() || null,
            beneficiaryBankName: dto.beneficiaryBankName?.trim() || null,
            content: printContent.summary || printContent.lines[0]?.content || 'Thanh toán phí bảo hiểm hàng hóa',
            referenceNo: insurance.policyNo || insurance.charterOrder.purchaseOrder?.orderNo || insurance.charterOrder.charterOrderNo,
            invoiceNo: dto.invoiceNo?.trim() || null,
            amountVnd: new Prisma.Decimal(amount),
            paymentDeadline: dto.paymentDeadline ? new Date(dto.paymentDeadline) : null,
            note: dto.note?.trim() || null,
            requesterName: dto.requesterName.trim(),
            requesterDepartment: dto.requesterDepartment?.trim() || null,
            printContent: printContent as unknown as Prisma.InputJsonObject,
        }
    }

    private storedPrint(request: { printContent: Prisma.JsonValue | null }): PaymentPrintContent | null {
        const value = request.printContent as unknown as PaymentPrintContent | null
        return value && Array.isArray(value.lines) ? value : null
    }

    private insuranceSummary(insurance: InsuranceRow) {
        return {
            id: insurance.id,
            policyNo: insurance.policyNo,
            policyDate: insurance.policyDate,
            premiumAmount: money(insurance.premiumAmount),
            vatRate: insurance.vatRate == null ? null : Number(insurance.vatRate),
            vatAmount: money(insurance.vatAmount),
            insuranceCompany: { id: insurance.insuranceCompany.id, code: insurance.insuranceCompany.code, name: insurance.insuranceCompany.name },
            charterOrder: {
                id: insurance.charterOrder.id,
                charterOrderNo: insurance.charterOrder.charterOrderNo,
                termOrderNo: insurance.charterOrder.purchaseOrder?.orderNo ?? null,
                vesselName: insurance.charterOrder.vessel?.name ?? null,
            },
        }
    }

    private requestView(
        request: Prisma.GeneralPaymentRequestGetPayload<object> & { payments?: Array<{ amountVnd: Prisma.Decimal; proofFileUrl: string | null; reconciliations: Array<{ id: string }> }> },
        fallback: PaymentPrintContent,
    ) {
        return {
            id: request.id,
            requestNo: request.requestNo,
            requestDate: request.requestDate,
            status: request.status,
            paymentDeadline: request.paymentDeadline,
            requesterName: request.requesterName,
            requesterDepartment: request.requesterDepartment,
            beneficiaryName: request.beneficiaryName,
            beneficiaryAccountNo: request.beneficiaryAccountNo,
            beneficiaryAccountName: request.beneficiaryAccountName,
            beneficiaryBankName: request.beneficiaryBankName,
            invoiceNo: request.invoiceNo,
            note: request.note,
            amountVnd: Number(request.amountVnd),
            approvalNote: request.approvalNote,
            approvedAt: request.approvedAt,
            returnedReason: request.returnedReason,
            editable: EDITABLE_STATUSES.includes(request.status),
            printContent: this.storedPrint(request) ?? fallback,
            payment: this.paymentSummary({ ...request, payments: request.payments ?? [] }),
        }
    }
}
