import { Prisma } from '@prisma/client'
import { INSURANCE_PAYMENT_EVENTS } from './notification-events'
import type { NotificationOutboxService } from './notification-outbox.service'

/** Nguồn của đề nghị chi phí bảo hiểm trên GeneralPaymentRequest.sourceType. */
export const INSURANCE_PAYMENT_SOURCE_TYPE = 'SHIP_CHARTER_INSURANCE'
/** Việc ("Việc của tôi") gắn với chính đề nghị chi. */
export const GENERAL_PAYMENT_WORK_SOURCE = 'GENERAL_PAYMENT_REQUEST'
export const INSURANCE_PAYMENT_ACTIONS = {
    APPROVE: 'APPROVE_INSURANCE_PAYMENT',
    PAY: 'PAY_INSURANCE_PAYMENT',
    FIX: 'FIX_INSURANCE_PAYMENT',
} as const
const ALL_ACTIONS = Object.values(INSURANCE_PAYMENT_ACTIONS)

/** Quyền nhận việc của từng bước. */
const APPROVER_PERMISSIONS = ['operations.payment_requests.approve']
const BANK_PERMISSIONS = ['banking.update']

type NotifyRequest = {
    id: string
    requestNo: string
    sourceType: string | null
    sourceId: string | null
    beneficiaryName: string
    beneficiaryAccountNo: string | null
    beneficiaryBankName: string | null
    content: string
    amountVnd: Prisma.Decimal | number | string
    requesterName: string | null
    createdById: string | null
}

type Kind = 'requested' | 'approved' | 'rejected' | 'bankReturned' | 'paid' | 'cancelled'
type Client = Pick<Prisma.TransactionClient, 'notificationOutbox'>

/**
 * Thông báo + việc cho đề nghị thanh toán bảo hiểm. Đề nghị chi khác lập tay (không có nguồn)
 * thì bỏ qua, giữ nguyên cách cũ.
 *
 * - requested: việc "Duyệt" cho kế toán trưởng; đóng việc "Sửa" của người lập (gửi lại).
 * - approved: việc "Chuyển tiền" cho ngân hàng; đóng việc "Duyệt".
 * - rejected / bankReturned: việc "Sửa" cho người lập; đóng việc của bước trước.
 * - paid: báo người lập; đóng việc "Chuyển tiền".
 * - cancelled: đóng mọi việc còn mở.
 */
export async function notifyInsurancePayment(
    outbox: NotificationOutboxService,
    request: NotifyRequest,
    kind: Kind,
    extra: { note?: string | null; round?: string } = {},
    tx?: Client,
) {
    if (request.sourceType !== INSURANCE_PAYMENT_SOURCE_TYPE) return
    const workItem = { sourceType: GENERAL_PAYMENT_WORK_SOURCE, sourceId: request.id }
    if (kind === 'cancelled') {
        await outbox.resolveWorkItems([{ ...workItem, actions: ALL_ACTIONS }], tx)
        return
    }
    const config = {
        requested: { event: INSURANCE_PAYMENT_EVENTS.APPROVAL_REQUESTED, action: INSURANCE_PAYMENT_ACTIONS.APPROVE, resolved: [INSURANCE_PAYMENT_ACTIONS.FIX], to: { recipientPermissionCodes: APPROVER_PERMISSIONS } },
        approved: { event: INSURANCE_PAYMENT_EVENTS.APPROVED, action: INSURANCE_PAYMENT_ACTIONS.PAY, resolved: [INSURANCE_PAYMENT_ACTIONS.APPROVE], to: { recipientPermissionCodes: BANK_PERMISSIONS } },
        rejected: { event: INSURANCE_PAYMENT_EVENTS.REJECTED, action: INSURANCE_PAYMENT_ACTIONS.FIX, resolved: [INSURANCE_PAYMENT_ACTIONS.APPROVE], to: { recipientUserIds: request.createdById ? [request.createdById] : [] } },
        bankReturned: { event: INSURANCE_PAYMENT_EVENTS.BANK_RETURNED, action: INSURANCE_PAYMENT_ACTIONS.FIX, resolved: [INSURANCE_PAYMENT_ACTIONS.PAY], to: { recipientUserIds: request.createdById ? [request.createdById] : [] } },
        paid: { event: INSURANCE_PAYMENT_EVENTS.PAID, action: null, resolved: [INSURANCE_PAYMENT_ACTIONS.PAY], to: { recipientUserIds: request.createdById ? [request.createdById] : [] } },
    }[kind]
    const amount = Number(request.amountVnd)
    await outbox.emit(
        {
            eventType: config.event,
            aggregateType: GENERAL_PAYMENT_WORK_SOURCE,
            aggregateId: request.id,
            dedupeKey: `${config.event}:${request.id}:${extra.round ?? Date.now()}`,
            payload: {
                entityType: GENERAL_PAYMENT_WORK_SOURCE,
                entityId: request.id,
                workItemSourceType: GENERAL_PAYMENT_WORK_SOURCE,
                workItemSourceId: request.id,
                insuranceId: request.sourceId,
                requestNo: request.requestNo,
                requesterName: request.requesterName || 'Người lập',
                beneficiaryName: request.beneficiaryName,
                beneficiaryAccount: [request.beneficiaryAccountNo, request.beneficiaryBankName].filter(Boolean).join(' - ') || 'chưa có số tài khoản',
                content: request.content,
                amountText: Number.isFinite(amount) ? Math.round(amount).toLocaleString('vi-VN') : String(request.amountVnd),
                note: extra.note?.trim() || 'không ghi lý do',
                ...(config.action ? { actionRequired: true, action: config.action } : {}),
                resolvedActions: config.resolved,
                ...config.to,
            },
        },
        tx,
    )
}
