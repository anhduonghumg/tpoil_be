/** Phòng phụ trách một bước. Khớp với phân hệ (workspace) bên frontend. */
export const WORKFLOW_DEPARTMENTS = ['PURCHASE', 'SALES', 'BANKING', 'OPERATIONS', 'WAREHOUSE', 'ACCOUNTING', 'LEGAL', 'EXECUTIVE'] as const
export type WorkflowDepartmentKey = (typeof WORKFLOW_DEPARTMENTS)[number]

export const WORKFLOW_DEPARTMENT_LABELS: Record<WorkflowDepartmentKey, string> = {
    PURCHASE: 'Mua hàng',
    SALES: 'Bán hàng',
    BANKING: 'Ngân hàng',
    OPERATIONS: 'Vận hành',
    WAREHOUSE: 'Kho',
    ACCOUNTING: 'Kế toán',
    LEGAL: 'Pháp chế',
    EXECUTIVE: 'Ban giám đốc',
}

/** Nhánh của luồng: các nhánh chạy song song, mỗi nhánh có thứ tự bước riêng. */
export type WorkflowTrack = 'DOC' | 'MONEY' | 'SHIP' | 'GOODS'

export type WorkflowStepDef = {
    key: string
    track: WorkflowTrack
    department: WorkflowDepartmentKey
    /** Tên việc hiện trong danh sách, ví dụ "Nhập kho hàng TERM". */
    title: string
    /** Tên ngắn trên thanh tiến độ hồ sơ, ví dụ "Nhập kho". */
    label: string
    /** Bước phải xong trước (bước bị bỏ qua coi như đã xong). */
    requires: string[]
    /** Thời gian dự kiến mặc định; bảng WorkflowStepSetting ghi đè được. */
    expectedHours: number
    /** Nút hành động: chữ trên nút và màn mở ra (:caseId thay bằng id hồ sơ). */
    action: { label: string; path: string }
}

/** Trạng thái một bước, đọc từ chứng từ thật. */
export type WorkflowStepFact = {
    /** SKIPPED: bước không áp dụng cho hồ sơ này (ví dụ đi đường bộ thì không có bước thuê tàu). */
    applicable: boolean
    done: boolean
    /** Thời điểm xong lấy từ chứng từ; không có thì lấy lúc hệ thống phát hiện. */
    doneAt?: Date | null
    /** Ghi chú ngắn cho người làm, ví dụ "Giám đốc trả lại kế hoạch". */
    note?: string | null
    /** Mốc dự kiến riêng của bước, ví dụ ETA của tàu. */
    expectedAt?: Date | null
    /** Bước chỉ tới lượt từ mốc này, ví dụ gia hạn hợp đồng từ 30 ngày trước ngày hết hạn. */
    availableAt?: Date | null
    /** Hạn cứng của bước, thay cho hạn tính theo giờ dự kiến, ví dụ ngày hết hạn hợp đồng. */
    dueAt?: Date | null
}

export type WorkflowCaseFacts = {
    caseId: string
    caseCode: string
    title: string
    /** Mô tả ngắn hiện dưới tên việc: hàng, số lượng, NCC... */
    detail: string
    openedAt: Date
    cancelled: boolean
    completed: boolean
    completedAt?: Date | null
    steps: Record<string, WorkflowStepFact>
}

export type WorkflowFlowDef = {
    code: string
    label: string
    steps: WorkflowStepDef[]
}

/** Kết quả tính cho một bước sau khi xét thứ tự các bước. */
export type ResolvedStep = {
    def: WorkflowStepDef
    state: 'DONE' | 'OPEN' | 'BLOCKED' | 'SKIPPED'
    doneAt: Date | null
    note: string | null
    /** Lúc tới lượt (OPEN) hoặc dự kiến tới lượt (BLOCKED). */
    availableAt: Date | null
    /** Dự kiến xong. */
    expectedAt: Date | null
    /** Bước đang chặn (với BLOCKED): các bước trước chưa xong. */
    waitingOn: string[]
}
