import { Prisma } from '@prisma/client'
import dayjs from 'dayjs'
import { CONTRACT_EXPIRING_IN_DAYS } from 'src/common/constants/constants'
import type { WorkflowCaseFacts, WorkflowFlowDef, WorkflowStepFact } from '../workflow.types'

export const CONTRACT_LEGAL_FLOW_CODE = 'CONTRACT_LEGAL'

/** Hợp đồng thuê kho do Vận hành quản ở màn riêng, không vào hộp việc Pháp chế (khớp màn Hợp đồng). */
export const CONTRACT_LEGAL_EXCLUDED_TYPES = ['WAREHOUSE_RENTAL']

const DAY = 24 * 3_600_000

/**
 * Việc của Pháp chế trên từng hợp đồng (mua, bán, đại lý):
 * - Duyệt: hợp đồng còn Nháp / Chờ duyệt → pháp chế review, chuyển sang Hiệu lực.
 * - Bản ký: hợp đồng hiệu lực mà chưa có bản scan đã ký → bổ sung.
 * - Gia hạn: từ 30 ngày trước ngày hết hạn (cùng mốc màn Cảnh báo hết hạn) → gia hạn hoặc thanh lý.
 *   Xong khi có hợp đồng gia hạn hoặc hợp đồng đã chấm dứt.
 */
export const CONTRACT_LEGAL_FLOW: WorkflowFlowDef = {
    code: CONTRACT_LEGAL_FLOW_CODE,
    label: 'Hợp đồng',
    steps: [
        { key: 'review', track: 'DOC', department: 'LEGAL', title: 'Review / duyệt hợp đồng', label: 'Duyệt HĐ', requires: [], expectedHours: 48, action: { label: 'Mở hợp đồng', path: '/contracts?edit=:caseId' } },
        { key: 'signedScan', track: 'DOC', department: 'LEGAL', title: 'Bổ sung bản scan hợp đồng đã ký', label: 'Bản ký', requires: ['review'], expectedHours: 72, action: { label: 'Tải bản ký', path: '/contracts?edit=:caseId' } },
        { key: 'renew', track: 'DOC', department: 'LEGAL', title: 'Gia hạn / thanh lý hợp đồng sắp hết hạn', label: 'Gia hạn', requires: ['review'], expectedHours: CONTRACT_EXPIRING_IN_DAYS * 24, action: { label: 'Gia hạn', path: '/contracts?renew=:caseId' } },
    ],
}

export const CONTRACT_LEGAL_CASE_INCLUDE = {
    customer: { select: { code: true, name: true } },
    contractType: { select: { code: true, name: true } },
    attachments: { where: { category: 'ScanSigned' }, select: { id: true } },
    renewals: { where: { deletedAt: null, status: { not: 'Cancelled' } }, select: { id: true, code: true } },
} satisfies Prisma.ContractInclude

export type ContractLegalCaseRecord = Prisma.ContractGetPayload<{ include: typeof CONTRACT_LEGAL_CASE_INCLUDE }>

const fmt = (d: Date) => dayjs(d).format('DD/MM/YYYY')

/**
 * Đọc hợp đồng ra trạng thái từng bước.
 *
 * `tracked`: các bước đã từng có việc → lúc việc đó tới lượt. Hợp đồng nhập trước khi có hộp việc mà đã
 * xong một bước (đã hiệu lực, đã có bản ký) thì bỏ qua bước đó thay vì ghi một việc "xong" giả vào lịch
 * sử — số liệu hiệu suất của Pháp chế chỉ tính việc thật sự đi qua hộp việc.
 *
 * Duyệt / bản ký tính hạn từ lúc việc xuất hiện (rồi giữ mốc đó), không từ ngày tạo hợp đồng: hợp đồng
 * cũ thiếu bản ký không vừa lên đã "trễ vài tháng". Hợp đồng mới thì hai mốc này gần như trùng nhau.
 */
export function contractLegalCaseFacts(contract: ContractLegalCaseRecord, tracked: Map<string, Date>, now = new Date()): WorkflowCaseFacts {
    const status = contract.status
    const inReview = status === 'Draft' || status === 'Pending'
    const hasScan = contract.attachments.length > 0
    const renewed = contract.renewals.length > 0
    const windowStart = new Date(contract.endDate.getTime() - CONTRACT_EXPIRING_IN_DAYS * DAY)
    const daysLeft = Math.ceil((contract.endDate.getTime() - now.getTime()) / DAY)

    const steps: Record<string, WorkflowStepFact> = {
        review: {
            applicable: inReview || tracked.has('review'),
            done: !inReview,
            availableAt: tracked.get('review') ?? now,
            note: status === 'Pending' ? 'Đang chờ duyệt' : null,
        },
        signedScan: {
            applicable: tracked.has('signedScan') || (!hasScan && (inReview || status === 'Active')),
            done: hasScan,
            availableAt: tracked.get('signedScan') ?? now,
        },
        renew: {
            applicable: tracked.has('renew') || (status === 'Active' && !renewed && now >= windowStart),
            done: renewed || status === 'Terminated',
            availableAt: windowStart,
            dueAt: contract.endDate,
            note: renewed
                ? `Đã gia hạn: ${contract.renewals.map((r) => r.code).join(', ')}`
                : daysLeft >= 0
                  ? `Hết hạn ${fmt(contract.endDate)} (còn ${daysLeft} ngày)`
                  : `Đã hết hạn ${fmt(contract.endDate)} (quá ${-daysLeft} ngày)`,
        },
    }

    // Không còn bước nào phải làm (đã duyệt, có bản ký, chưa tới mốc gia hạn) thì đóng hồ sơ cho gọn;
    // tới mốc gia hạn, lần soát sau tự mở lại.
    const pending = Object.values(steps).some((s) => s.applicable && !s.done)
    const completed = status === 'Terminated' || !pending
    const party = contract.customer?.name ?? contract.customer?.code
    return {
        caseId: contract.id,
        caseCode: contract.code,
        title: `${contract.code} · ${contract.name}`,
        detail: [contract.contractType?.name, party, `${fmt(contract.startDate)} – ${fmt(contract.endDate)}`].filter(Boolean).join(' · '),
        openedAt: contract.createdAt,
        cancelled: status === 'Cancelled' || !!contract.deletedAt,
        completed,
        completedAt: completed ? contract.updatedAt : null,
        steps,
    }
}
