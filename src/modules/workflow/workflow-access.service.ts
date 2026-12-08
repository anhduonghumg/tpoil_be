import { Injectable } from '@nestjs/common'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { WORKFLOW_DEPARTMENTS, type WorkflowDepartmentKey } from './workflow.types'

/**
 * Mã phòng ban trong sơ đồ tổ chức → phòng của hộp việc. Phòng cha gồm mọi phòng con, trừ Phòng Vận hành:
 * TP vận hành lo tàu/xe, việc kho (nhập kho, mở xuất) giao riêng cho Kho & Giám định (VH-KGD).
 */
const ORG_DEPARTMENT_MAP: Record<string, WorkflowDepartmentKey[]> = {
    'KD': ['PURCHASE', 'SALES'],
    'KD-MH': ['PURCHASE'],
    'KD-BB': ['SALES'],
    'KD-BL': ['SALES'],
    'KD-BL-TH': ['SALES'],
    'KD-BL-HP': ['SALES'],
    'TCKT': ['BANKING', 'ACCOUNTING'],
    'TCKT-NH': ['BANKING'],
    'TCKT-TH': ['ACCOUNTING'],
    'TCKT-CN': ['ACCOUNTING'],
    'TCKT-QUY': ['ACCOUNTING'],
    'VH': ['OPERATIONS'],
    'VH-KGD': ['WAREHOUSE'],
    'VH-TX': ['OPERATIONS'],
    'BGD': ['EXECUTIVE'],
    'PC': ['LEGAL'],
}

/** Tài khoản chưa gắn nhân viên/phòng ban thì suy ra phòng từ quyền nghiệp vụ. */
const PERMISSION_MAP: [string, WorkflowDepartmentKey][] = [
    ['purchases.create', 'PURCHASE'],
    ['purchases.update', 'PURCHASE'],
    ['sales.create', 'SALES'],
    ['sales.update', 'SALES'],
    ['banking.create', 'BANKING'],
    ['banking.update', 'BANKING'],
    ['operations.warehouse.manage', 'WAREHOUSE'],
    ['operations.charter.manage', 'OPERATIONS'],
    ['purchases.payment_requests.approve', 'EXECUTIVE'],
    // Chỉ pháp chế được xóa hợp đồng; sửa/tạo thì Kinh doanh, Mua hàng cũng có.
    ['contracts.delete', 'LEGAL'],
]

@Injectable()
export class WorkflowAccessService {
    constructor(private readonly prisma: PrismaService) {}

    /** Các phòng mà người dùng phụ trách. Một người kiêm nhiều phòng thì thấy việc của tất cả. */
    async departmentsOf(userId: string, permissions: string[]): Promise<WorkflowDepartmentKey[]> {
        if (permissions.includes('system.rbac.admin')) return [...WORKFLOW_DEPARTMENTS]

        const keys = new Set<WorkflowDepartmentKey>()
        const now = new Date()
        const employee = await this.prisma.employee.findFirst({
            where: { userId },
            select: {
                memberships: { where: { OR: [{ endDate: null }, { endDate: { gt: now } }] }, select: { department: { select: { code: true } } } },
                managerRoles: { where: { OR: [{ endDate: null }, { endDate: { gt: now } }] }, select: { department: { select: { code: true } } } },
            },
        })
        const codes = [...(employee?.memberships ?? []), ...(employee?.managerRoles ?? [])].map((d) => d.department.code)
        for (const code of codes) for (const key of ORG_DEPARTMENT_MAP[code] ?? []) keys.add(key)

        // Đã gắn phòng ban thì theo phòng ban; quyền chỉ để suy ra phòng cho tài khoản chưa gắn.
        if (!keys.size) {
            for (const [perm, key] of PERMISSION_MAP) if (permissions.includes(perm)) keys.add(key)
            // Có quyền điều phối tàu là người lo tàu/xe: quyền kho chỉ để làm thay, không nhận việc kho.
            if (keys.has('OPERATIONS')) keys.delete('WAREHOUSE')
        }
        return WORKFLOW_DEPARTMENTS.filter((k) => keys.has(k))
    }
}
