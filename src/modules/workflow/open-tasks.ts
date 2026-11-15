import { WorkflowTaskStatus } from '@prisma/client'
import type { PrismaService } from 'src/infra/prisma/prisma.service'
import type { WorkflowFlowDef } from './workflow.types'

export type OpenTask = {
    stepKey: string
    title: string
    departmentKey: string
    status: WorkflowTaskStatus
    availableAt: Date
    expectedAt: Date
    note: string | null
}

/**
 * Việc đang mở trong hộp việc của từng hồ sơ, để màn danh sách / chi tiết chứng từ hiện "việc tiếp theo".
 * Việc của phòng người xem lên trước; cùng phòng thì theo thứ tự bước trong luồng.
 */
export async function openWorkflowTasks(prisma: PrismaService, flow: WorkflowFlowDef, caseIds: string[], departments: string[] = []) {
    const byCase = new Map<string, OpenTask[]>()
    if (!caseIds.length) return byCase
    const order = new Map(flow.steps.map((step, index) => [step.key, index]))
    const rows = await prisma.workflowTask.findMany({
        where: { flowCode: flow.code, caseId: { in: caseIds }, status: { in: [WorkflowTaskStatus.OPEN, WorkflowTaskStatus.IN_PROGRESS] } },
        select: { caseId: true, stepKey: true, title: true, departmentKey: true, status: true, availableAt: true, expectedAt: true, note: true },
    })
    for (const { caseId, ...task } of rows) {
        const list = byCase.get(caseId) ?? []
        list.push(task)
        byCase.set(caseId, list)
    }
    const mine = (task: OpenTask) => (departments.includes(task.departmentKey) ? 0 : 1)
    const step = (task: OpenTask) => order.get(task.stepKey) ?? 99
    for (const list of byCase.values()) list.sort((a, b) => mine(a) - mine(b) || step(a) - step(b))
    return byCase
}
