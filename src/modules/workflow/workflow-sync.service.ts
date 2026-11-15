import { Injectable, Logger } from '@nestjs/common'
import { Prisma, WorkflowTaskStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { COMMERCIAL_LOT_CASE_INCLUDE, COMMERCIAL_LOT_FLOW, commercialLotCaseFacts } from './flows/commercial-lot.flow'
import { COMMERCIAL_RETAIL_CASE_INCLUDE, COMMERCIAL_RETAIL_FLOW, commercialRetailCaseFacts } from './flows/commercial-retail.flow'
import { TERM_CASE_INCLUDE, TERM_PURCHASE_FLOW, TERM_PURCHASE_FLOW_CODE, termCaseFacts } from './flows/term-purchase.flow'
import { projectedEnd, resolveCase } from './workflow-engine'
import type { ResolvedStep, WorkflowCaseFacts, WorkflowFlowDef } from './workflow.types'

const ACTIVE: WorkflowTaskStatus[] = [WorkflowTaskStatus.OPEN, WorkflowTaskStatus.IN_PROGRESS]

/** Bước chưa tới lượt, lưu vào hồ sơ để màn "Việc của tôi" hiện việc dự kiến ở kỳ sau. */
export type ProjectedStep = {
    stepKey: string
    departmentKey: string
    title: string
    availableAt: string
    expectedAt: string
    waitingOn: string[]
}

/**
 * Đồng bộ bảng việc với chứng từ thật. Chạy lại bao nhiêu lần cũng cho cùng kết quả,
 * nên vừa gọi ngay sau mỗi thao tác, vừa có vòng soát định kỳ để không sót.
 */
@Injectable()
export class WorkflowSyncService {
    private readonly logger = new Logger(WorkflowSyncService.name)
    private readonly pending = new Set<string>()
    private timer?: NodeJS.Timeout

    constructor(private readonly prisma: PrismaService) {}

    /** Gom các yêu cầu trong vài trăm ms rồi tính một lần, không làm chậm thao tác của người dùng. */
    schedule(purchaseOrderId: string | null | undefined) {
        if (!purchaseOrderId) return
        this.pending.add(purchaseOrderId)
        if (this.timer) return
        this.timer = setTimeout(() => {
            this.timer = undefined
            const ids = [...this.pending]
            this.pending.clear()
            void (async () => {
                for (const id of ids) {
                    await this.syncOrder(id).catch((e: unknown) => this.logger.warn(`Đồng bộ việc đơn ${id} lỗi: ${String(e)}`))
                }
            })()
        }, 400)
    }

    private allTimer?: NodeJS.Timeout
    private lastAll = 0

    /** Soát lại cả lượt, gộp nhiều yêu cầu liền nhau thành một lần (tối đa 1 lần / 10 giây). */
    scheduleAll() {
        if (this.allTimer) return
        const wait = Math.max(500, this.lastAll + 10_000 - Date.now())
        this.allTimer = setTimeout(() => {
            this.allTimer = undefined
            this.lastAll = Date.now()
            void this.syncAllOpen().catch((e: unknown) => this.logger.warn(`Soát việc lỗi: ${String(e)}`))
        }, wait)
    }

    /** Soát lại mọi đơn TERM và đơn mua thương mại (lô, lẻ) còn mở (và đơn vừa đóng gần đây để chốt việc còn treo). */
    async syncAllOpen() {
        const since = new Date(Date.now() - 2 * 24 * 3_600_000)
        const orders = await this.prisma.purchaseOrder.findMany({
            where: {
                OR: [{ bizType: 'TERM' }, { bizType: 'COMMERCIAL', orderType: { in: ['LOT', 'SINGLE'] } }],
                AND: [{ OR: [{ status: { notIn: ['COMPLETED', 'CANCELLED'] } }, { updatedAt: { gte: since } }] }],
            },
            select: { id: true, bizType: true, orderType: true },
        })
        let ok = 0
        for (const o of orders) {
            try {
                if (o.bizType === 'TERM') await this.syncTermOrder(o.id)
                else if (o.orderType === 'LOT') await this.syncCommercialLot(o.id)
                else await this.syncCommercialRetail(o.id)
                ok += 1
            } catch (e) {
                this.logger.warn(`Đồng bộ việc đơn ${o.id} lỗi: ${String(e)}`)
            }
        }
        return { total: orders.length, ok }
    }

    /** Đồng bộ một đơn mua theo đúng luồng của nó (TERM / mua lô); đơn khác thì bỏ qua. */
    async syncOrder(purchaseOrderId: string) {
        const order = await this.prisma.purchaseOrder.findUnique({ where: { id: purchaseOrderId }, select: { bizType: true, orderType: true } })
        if (!order) return null
        if (order.bizType === 'TERM') return this.syncTermOrder(purchaseOrderId)
        if (order.orderType === 'LOT') return this.syncCommercialLot(purchaseOrderId)
        if (order.orderType === 'SINGLE') return this.syncCommercialRetail(purchaseOrderId)
        return null
    }

    async syncCommercialRetail(purchaseOrderId: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: { id: purchaseOrderId, bizType: 'COMMERCIAL', orderType: 'SINGLE' },
            include: COMMERCIAL_RETAIL_CASE_INCLUDE,
        })
        if (!order) return null
        return this.syncCase(COMMERCIAL_RETAIL_FLOW, commercialRetailCaseFacts(order))
    }

    async syncCommercialLot(purchaseOrderId: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: { id: purchaseOrderId, bizType: 'COMMERCIAL', orderType: 'LOT' },
            include: COMMERCIAL_LOT_CASE_INCLUDE,
        })
        if (!order) return null
        return this.syncCase(COMMERCIAL_LOT_FLOW, commercialLotCaseFacts(order))
    }

    async syncTermOrder(purchaseOrderId: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: { id: purchaseOrderId, bizType: 'TERM' },
            include: TERM_CASE_INCLUDE,
        })
        if (!order) return null
        return this.syncCase(TERM_PURCHASE_FLOW, termCaseFacts(order))
    }

    private async hoursResolver(flow: WorkflowFlowDef) {
        const rows = await this.prisma.workflowStepSetting.findMany({ where: { flowCode: flow.code } })
        const custom = new Map(rows.map((r) => [r.stepKey, r.expectedHours]))
        const defaults = new Map(flow.steps.map((s) => [s.key, s.expectedHours]))
        return (key: string) => custom.get(key) ?? defaults.get(key) ?? 24
    }

    private async syncCase(flow: WorkflowFlowDef, facts: WorkflowCaseFacts) {
        const hoursOf = await this.hoursResolver(flow)
        return this.prisma.$transaction(async (tx) => {
            // Khóa theo hồ sơ: web (ngay sau thao tác) và worker (vòng soát) không đồng bộ chồng lên nhau.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`workflow:${flow.code}:${facts.caseId}`}))`
            const now = new Date()
            const current = await tx.workflowCase.findUnique({ where: { flowCode_caseId: { flowCode: flow.code, caseId: facts.caseId } }, select: { cancelledAt: true } })
            const existing = await tx.workflowTask.findMany({ where: { flowCode: flow.code, caseId: facts.caseId } })
            const byStep = new Map(existing.map((t) => [t.stepKey, t]))

            const steps = resolveCase(flow, facts, { now, hoursOf, knownDoneAt: (k) => byStep.get(k)?.doneAt })
            const closed = facts.cancelled || facts.completed
            const projected: ProjectedStep[] = closed
                ? []
                : steps
                      .filter((s) => s.state === 'BLOCKED')
                      .map((s) => ({
                          stepKey: s.def.key,
                          departmentKey: s.def.department,
                          title: s.def.title,
                          availableAt: s.availableAt!.toISOString(),
                          expectedAt: s.expectedAt!.toISOString(),
                          waitingOn: s.waitingOn,
                      }))
            const caseData = {
                caseCode: facts.caseCode,
                title: facts.title,
                completedAt: facts.completed ? (facts.completedAt ?? now) : null,
                cancelledAt: facts.cancelled ? (current?.cancelledAt ?? now) : null,
                projectedEndAt: closed ? null : projectedEnd(steps, now),
                meta: { detail: facts.detail, projected } as unknown as Prisma.InputJsonValue,
                lastSyncedAt: now,
            }
            const wfCase = await tx.workflowCase.upsert({
                where: { flowCode_caseId: { flowCode: flow.code, caseId: facts.caseId } },
                create: { flowCode: flow.code, caseId: facts.caseId, openedAt: facts.openedAt, ...caseData },
                update: caseData,
            })

            for (const step of steps) {
                await this.applyStep(tx, wfCase.id, flow.code, facts, step, byStep.get(step.def.key), closed, now)
            }
            return wfCase
        })
    }

    private async applyStep(
        tx: Prisma.TransactionClient,
        workflowCaseId: string,
        flowCode: string,
        facts: { caseId: string; detail: string },
        step: ResolvedStep,
        task: Prisma.WorkflowTaskGetPayload<object> | undefined,
        closed: boolean,
        now: Date,
    ) {
        const base = {
            track: step.def.track,
            departmentKey: step.def.department,
            title: step.def.title,
            detail: facts.detail,
            note: step.note,
        }
        const event = (taskId: string, type: string, at = now, note?: string | null) => tx.workflowTaskEvent.create({ data: { taskId, type, at, note: note ?? null } })

        if (step.state === 'DONE') {
            const doneAt = step.doneAt ?? now
            if (!task) {
                // Bước đã xong từ trước khi có hộp việc (dữ liệu cũ): ghi lại làm lịch sử.
                const created = await tx.workflowTask.create({
                    data: { ...base, workflowCaseId, flowCode, caseId: facts.caseId, stepKey: step.def.key, status: 'DONE', availableAt: step.availableAt ?? doneAt, expectedAt: step.expectedAt ?? doneAt, doneAt },
                })
                await event(created.id, 'DONE', doneAt)
            } else if (task.status !== 'DONE') {
                await tx.workflowTask.update({ where: { id: task.id }, data: { ...base, status: 'DONE', doneAt, cancelledAt: null } })
                await event(task.id, 'DONE', doneAt)
            } else {
                // Giữ mốc tới lượt / dự kiến khớp với cách tính hiện tại (dùng cho số liệu hiệu suất).
                const availableAt = step.availableAt ?? task.availableAt
                const expectedAt = step.expectedAt ?? task.expectedAt
                const changed =
                    task.note !== base.note || task.detail !== base.detail || task.availableAt.getTime() !== availableAt.getTime() || task.expectedAt.getTime() !== expectedAt.getTime()
                if (changed) await tx.workflowTask.update({ where: { id: task.id }, data: { note: base.note, detail: base.detail, availableAt, expectedAt } })
            }
            return
        }

        if (step.state === 'OPEN' && !closed) {
            const timing = { availableAt: step.availableAt ?? now, expectedAt: step.expectedAt ?? now }
            if (!task) {
                const created = await tx.workflowTask.create({
                    data: { ...base, ...timing, workflowCaseId, flowCode, caseId: facts.caseId, stepKey: step.def.key, status: 'OPEN' },
                })
                await event(created.id, 'CREATED', timing.availableAt)
            } else if (!ACTIVE.includes(task.status)) {
                // Bước đã xong hoặc đã hủy nay phải làm lại (ví dụ giám đốc trả kế hoạch).
                await tx.workflowTask.update({ where: { id: task.id }, data: { ...base, ...timing, status: 'OPEN', doneAt: null, cancelledAt: null, startedAt: null } })
                await event(task.id, 'REOPENED')
            } else if (
                task.title !== base.title ||
                task.detail !== base.detail ||
                task.note !== base.note ||
                task.departmentKey !== base.departmentKey ||
                task.availableAt.getTime() !== timing.availableAt.getTime() ||
                task.expectedAt.getTime() !== timing.expectedAt.getTime()
            ) {
                await tx.workflowTask.update({ where: { id: task.id }, data: { ...base, ...timing } })
            }
            return
        }

        // Chưa tới lượt, không áp dụng, hoặc hồ sơ đã đóng: việc đang mở (nếu có) thì hủy.
        if (task && ACTIVE.includes(task.status)) {
            await tx.workflowTask.update({ where: { id: task.id }, data: { status: 'CANCELLED', cancelledAt: now } })
            await event(task.id, 'CANCELLED')
        }
    }
}

export { TERM_PURCHASE_FLOW_CODE }
