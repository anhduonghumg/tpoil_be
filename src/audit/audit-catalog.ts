import type { PrismaService } from 'src/infra/prisma/prisma.service'
import { MODULE_CODES } from 'src/common/constants/modules'

/**
 * Danh mục nhật ký hệ thống: đối tượng, trường, hành động — nhãn tiếng Việt ở một chỗ.
 * Nhật ký lưu sẵn chữ đã định dạng (VD "500.000.000 đ") để đọc lại về sau vẫn đúng như lúc ghi.
 */

export type AuditFieldType = 'text' | 'money' | 'number' | 'date' | 'bool' | 'enum' | 'list'
export type AuditFieldDef = { label: string; type?: AuditFieldType; options?: Record<string, string> }
type Db = Pick<PrismaService, 'party' | 'employee' | 'department' | 'contract' | 'contractType' | 'customerGroup' | 'customerAddress' | 'user' | 'role' | 'merchantType'>

export type AuditEntityDef = {
    label: string
    /** Chỉ các trường có nhãn mới được so và hiện; trường kỹ thuật (id, createdAt…) tự bỏ qua. */
    fields: Record<string, AuditFieldDef>
    /** Đọc bản ghi thành object phẳng (quan hệ đã đổi ra tên) để so trước/sau. */
    load?: (db: Db, id: string) => Promise<Record<string, unknown> | null>
    /** Tên tham số đường dẫn chứa id (mặc định `id`). */
    idParam?: string
    code?: (o: Record<string, unknown>) => string | null | undefined
    name?: (o: Record<string, unknown>) => string | null | undefined
}

const ACTIVE_OPTS = { true: 'Đang dùng', false: 'Ngừng dùng' }
const str = (v: unknown) => (v === null || v === undefined || typeof v === 'object' ? null : String(v))

export const AUDIT_ENTITIES: Record<string, AuditEntityDef> = {
    INPUT_INVOICE: { label: 'Hóa đơn đầu vào', fields: {} },
    // ---------- Hệ thống ----------
    USER: {
        label: 'Tài khoản',
        fields: {
            username: { label: 'Tên đăng nhập' },
            name: { label: 'Họ tên' },
            email: { label: 'Email' },
            isActive: { label: 'Trạng thái', type: 'enum', options: { true: 'Hoạt động', false: 'Đã khóa' } },
            employee: { label: 'Nhân viên' },
            roles: { label: 'Vai trò', type: 'list' },
        },
        load: async (db, id) => {
            const u = await db.user.findUnique({
                where: { id },
                include: { employee: { select: { fullName: true, code: true } }, roleBindings: { include: { role: { select: { name: true } } } } },
            })
            if (!u) return null
            return {
                username: u.username,
                name: u.name,
                email: u.email,
                isActive: u.isActive,
                employee: u.employee ? `${u.employee.code} – ${u.employee.fullName ?? ''}`.trim() : null,
                roles: [...new Set(u.roleBindings.map((b) => b.role.name))].sort(),
            }
        },
        code: (o) => str(o.username),
        name: (o) => str(o.name),
    },
    ROLE: {
        label: 'Vai trò',
        fields: {
            code: { label: 'Mã' },
            name: { label: 'Tên vai trò' },
            desc: { label: 'Mô tả' },
            permissions: { label: 'Quyền', type: 'list' },
        },
        load: async (db, id) => {
            const r = await db.role.findUnique({ where: { id }, include: { perms: { include: { permission: { select: { name: true, code: true } } } } } })
            if (!r) return null
            return { code: r.code, name: r.name, desc: r.desc, permissions: r.perms.map((p) => p.permission.name || p.permission.code).sort() }
        },
        code: (o) => str(o.code),
        name: (o) => str(o.name),
    },

    // ---------- Danh mục ----------
    CUSTOMER: {
        label: 'Khách hàng / NCC',
        fields: {
            code: { label: 'Mã' },
            name: { label: 'Tên' },
            taxCode: { label: 'Mã số thuế' },
            kind: { label: 'Loại pháp nhân', type: 'enum', options: { ORGANIZATION: 'Tổ chức', INDIVIDUAL: 'Cá nhân' } },
            type: { label: 'Nhóm khách', type: 'enum', options: { B2B: 'Doanh nghiệp', B2C: 'Cá nhân', Distributor: 'Nhà phân phối', Other: 'Khác' } },
            customerRoles: { label: 'Kênh bán', type: 'list', options: { Agent: 'Đại lý', Retail: 'Bán lẻ', Wholesale: 'Bán buôn', Other: 'Khác' } },
            status: { label: 'Trạng thái', type: 'enum', options: { Active: 'Đang giao dịch', Inactive: 'Ngừng giao dịch', Blacklisted: 'Danh sách đen' } },
            group: { label: 'Nhóm khách hàng' },
            billingAddress: { label: 'Địa chỉ xuất hóa đơn' },
            shippingAddress: { label: 'Địa chỉ giao hàng' },
            contactEmail: { label: 'Email liên hệ' },
            contactPhone: { label: 'Điện thoại' },
            bankAccountNo: { label: 'Số tài khoản' },
            creditLimit: { label: 'Hạn mức nợ', type: 'money' },
            tempLimit: { label: 'Hạn mức tạm thời', type: 'money' },
            tempFrom: { label: 'Hạn mức tạm từ ngày', type: 'date' },
            tempTo: { label: 'Hạn mức tạm đến ngày', type: 'date' },
            paymentTermDays: { label: 'Số ngày công nợ', type: 'number' },
            salesOwner: { label: 'NV kinh doanh' },
            accountingOwner: { label: 'NV kế toán' },
            bankAccounts: { label: 'Tài khoản ngân hàng', type: 'list' },
            note: { label: 'Ghi chú' },
        },
        load: async (db, id) => {
            const p = await db.party.findUnique({
                where: { id },
                include: {
                    group: { select: { name: true, code: true } },
                    salesOwnerEmp: { select: { fullName: true } },
                    accountingOwnerEmp: { select: { fullName: true } },
                    bankAccounts: { where: { isActive: true }, select: { bankName: true, accountNo: true, accountName: true } },
                },
            })
            if (!p) return null
            const { group, salesOwnerEmp, accountingOwnerEmp, bankAccounts, ...rest } = p
            return {
                ...rest,
                group: group ? group.name || group.code : null,
                salesOwner: salesOwnerEmp?.fullName ?? null,
                accountingOwner: accountingOwnerEmp?.fullName ?? null,
                bankAccounts: bankAccounts.map((b) => `${b.bankName} ${b.accountNo} (${b.accountName})`).sort(),
            }
        },
        code: (o) => str(o.code),
        name: (o) => str(o.name),
    },
    CUSTOMER_ADDRESS: {
        label: 'Địa chỉ khách hàng',
        fields: {
            customer: { label: 'Khách hàng' },
            addressLine: { label: 'Địa chỉ' },
            validFrom: { label: 'Hiệu lực từ', type: 'date' },
            validTo: { label: 'Hiệu lực đến', type: 'date' },
            note: { label: 'Ghi chú' },
        },
        idParam: 'addressId',
        load: async (db, id) => {
            const a = await db.customerAddress.findUnique({ where: { id }, include: { customer: { select: { code: true, name: true } } } })
            if (!a) return null
            return { ...a, customer: `${a.customer.code} – ${a.customer.name}`, customerCode: a.customer.code }
        },
        code: (o) => str(o.customerCode),
        name: (o) => str(o.addressLine),
    },
    CUSTOMER_GROUP: {
        label: 'Nhóm khách hàng',
        fields: { code: { label: 'Mã' }, name: { label: 'Tên nhóm' }, note: { label: 'Ghi chú' } },
        load: (db, id) => db.customerGroup.findUnique({ where: { id } }),
        code: (o) => str(o.code),
        name: (o) => str(o.name),
    },
    MERCHANT_TYPE: {
        label: 'Loại thương nhân',
        fields: {
            code: { label: 'Mã' },
            name: { label: 'Tên loại' },
            canSell: { label: 'Được bán cho họ', type: 'enum', options: { true: 'Có', false: 'Không' } },
            canBuy: { label: 'Được mua của họ', type: 'enum', options: { true: 'Có', false: 'Không' } },
            isActive: { label: 'Trạng thái', type: 'enum', options: { true: 'Đang dùng', false: 'Ngưng dùng' } },
            sortOrder: { label: 'Thứ tự' },
            note: { label: 'Ghi chú' },
        },
        load: (db, id) => db.merchantType.findUnique({ where: { id } }),
        code: (o) => str(o.code),
        name: (o) => str(o.name),
    },
    EMPLOYEE: {
        label: 'Nhân viên',
        fields: {
            code: { label: 'Mã NV' },
            fullName: { label: 'Họ tên' },
            title: { label: 'Chức danh' },
            status: {
                label: 'Trạng thái',
                type: 'enum',
                options: { active: 'Đang làm', inactive: 'Nghỉ', suspended: 'Tạm nghỉ', probation: 'Thử việc', terminated: 'Đã nghỉ việc' },
            },
            phone: { label: 'Điện thoại' },
            workEmail: { label: 'Email công việc' },
            manager: { label: 'Quản lý trực tiếp' },
            departments: { label: 'Phòng ban', type: 'list' },
            joinedAt: { label: 'Ngày vào làm', type: 'date' },
            leftAt: { label: 'Ngày nghỉ việc', type: 'date' },
            dob: { label: 'Ngày sinh', type: 'date' },
            gender: { label: 'Giới tính', type: 'enum', options: { male: 'Nam', female: 'Nữ', other: 'Khác' } },
        },
        load: async (db, id) => {
            const e = await db.employee.findUnique({
                where: { id },
                include: { manager: { select: { fullName: true } }, memberships: { include: { department: { select: { name: true } } } } },
            })
            if (!e) return null
            const { manager, memberships, ...rest } = e
            return { ...rest, manager: manager?.fullName ?? null, departments: memberships.map((m) => m.department.name).sort() }
        },
        code: (o) => str(o.code),
        name: (o) => str(o.fullName),
    },
    DEPARTMENT: {
        label: 'Phòng ban',
        fields: {
            code: { label: 'Mã' },
            name: { label: 'Tên phòng ban' },
            type: { label: 'Cấp', type: 'enum', options: { board: 'Ban lãnh đạo', office: 'Phòng', group: 'Nhóm', branch: 'Chi nhánh' } },
            parent: { label: 'Trực thuộc' },
            costCenter: { label: 'Trung tâm chi phí' },
        },
        load: async (db, id) => {
            const d = await db.department.findUnique({ where: { id }, include: { parent: { select: { name: true } } } })
            if (!d) return null
            return { ...d, parent: d.parent?.name ?? null }
        },
        code: (o) => str(o.code),
        name: (o) => str(o.name),
    },
    CONTRACT: {
        label: 'Hợp đồng',
        fields: {
            code: { label: 'Số hợp đồng' },
            name: { label: 'Tên hợp đồng' },
            kind: { label: 'Loại', type: 'enum', options: { SALES: 'Bán', PURCHASE: 'Mua' } },
            customer: { label: 'Đối tác' },
            contractType: { label: 'Loại hợp đồng' },
            startDate: { label: 'Ngày hiệu lực', type: 'date' },
            endDate: { label: 'Ngày hết hạn', type: 'date' },
            status: {
                label: 'Trạng thái',
                type: 'enum',
                options: { Draft: 'Nháp', Pending: 'Chờ duyệt', Active: 'Đang hiệu lực', Terminated: 'Đã thanh lý', Cancelled: 'Đã hủy' },
            },
            paymentTermDays: { label: 'Số ngày công nợ', type: 'number' },
            creditLimitOverride: { label: 'Hạn mức nợ riêng', type: 'money' },
            riskLevel: { label: 'Mức rủi ro', type: 'enum', options: { Low: 'Thấp', Medium: 'Trung bình', High: 'Cao' } },
        },
        load: async (db, id) => {
            const c = await db.contract.findUnique({ where: { id }, include: { customer: { select: { name: true } }, contractType: { select: { name: true } } } })
            if (!c) return null
            return { ...c, customer: c.customer?.name ?? null, contractType: c.contractType?.name ?? null }
        },
        code: (o) => str(o.code),
        name: (o) => str(o.customer) ?? str(o.name),
    },
    CONTRACT_TYPE: {
        label: 'Loại hợp đồng',
        fields: {
            code: { label: 'Mã' },
            name: { label: 'Tên' },
            description: { label: 'Mô tả' },
            isActive: { label: 'Trạng thái', type: 'enum', options: ACTIVE_OPTS },
            allowsTrading: { label: 'Cho phép mua bán', type: 'bool' },
        },
        load: (db, id) => db.contractType.findUnique({ where: { id } }),
        code: (o) => str(o.code),
        name: (o) => str(o.name),
    },

    // ---------- Ngân hàng (ghi theo nghiệp vụ, không so trường) ----------
    BANK_TXN: { label: 'Giao dịch ngân hàng', fields: {} },
    BANK_RECONCILIATION: { label: 'Đối soát ngân hàng', fields: {} },
    PAYMENT_REQUEST: { label: 'Đề nghị thanh toán', fields: {} },
    PAYMENT: { label: 'Khoản chi', fields: {} },
    TERM_PAYMENT_BATCH: { label: 'Đợt chi TERM', fields: {} },
    PAYMENT_PLAN: { label: 'Kế hoạch chi', fields: {} },
    SIGNING_SETTINGS: { label: 'Cấu hình ký số', fields: {} },
    SIGNING_CERTIFICATE: { label: 'Chứng thư số', fields: {} },
    SIGNED_DOCUMENT: { label: 'Tài liệu ký số', fields: {} },
}

/** Nhóm màu của hành động trên màn hình. */
export type AuditTone = 'create' | 'update' | 'delete' | 'approve' | 'reverse' | 'security'

export const AUDIT_ACTIONS: Record<string, { label: string; tone: AuditTone; sensitive?: boolean }> = {
    /** Dùng với @AuditAction để bỏ qua handler (VD xem trước khi nhập). */
    SKIP: { label: '', tone: 'update' },
    CREATE: { label: 'Tạo mới', tone: 'create' },
    UPDATE: { label: 'Sửa', tone: 'update' },
    DELETE: { label: 'Xóa', tone: 'delete', sensitive: true },
    IMPORT: { label: 'Nhập Excel', tone: 'create' },

    LOGIN: { label: 'Đăng nhập', tone: 'security' },
    LOGIN_FAILED: { label: 'Đăng nhập sai', tone: 'security', sensitive: true },
    LOGOUT: { label: 'Đăng xuất', tone: 'security' },
    PASSWORD_CHANGE: { label: 'Đổi mật khẩu', tone: 'security', sensitive: true },
    PASSWORD_RESET: { label: 'Đặt lại mật khẩu', tone: 'security', sensitive: true },
    ASSIGN_ROLES: { label: 'Gán vai trò', tone: 'security', sensitive: true },
    SET_PERMISSIONS: { label: 'Phân quyền', tone: 'security', sensitive: true },

    COMMERCIAL_PAYMENT_RECONCILED: { label: 'Đối soát chi TM', tone: 'approve' },
    COMMERCIAL_PAYMENT_RECONCILIATION_REVERSED: { label: 'Hủy đối soát chi TM', tone: 'reverse', sensitive: true },
    GENERAL_PAYMENT_RECONCILED: { label: 'Đối soát chi chung', tone: 'approve' },
    GENERAL_PAYMENT_RECONCILIATION_REVERSED: { label: 'Hủy đối soát chi chung', tone: 'reverse', sensitive: true },
    GENERAL_PAYMENT_REQUEST_CANCELLED: { label: 'Hủy đề nghị thanh toán', tone: 'reverse', sensitive: true },
    GENERAL_PAYMENT_REMOVED: { label: 'Gỡ khoản chi', tone: 'reverse', sensitive: true },
    BANK_FEE_SPLIT: { label: 'Tách phí ngân hàng', tone: 'update' },
    TERM_PAYMENT_BATCH_ITEM_UNMATCHED: { label: 'Bỏ khớp dòng đợt chi', tone: 'reverse', sensitive: true },
    TERM_PAYMENT_BATCH_CANCELLED: { label: 'Hủy đợt chi TERM', tone: 'reverse', sensitive: true },
    COMMERCIAL_PAYMENT_REMOVED: { label: 'Xóa lần chi', tone: 'reverse', sensitive: true },
    PAYMENT_REQUEST_CANCELLED: { label: 'Hủy đề nghị thanh toán', tone: 'reverse', sensitive: true },
    PAYMENT_PLAN_REVISED: { label: 'Điều chỉnh kế hoạch chi', tone: 'update' },
    PAYMENT_PLAN_DISBURSEMENT_LINKED: { label: 'Gắn giải ngân', tone: 'approve' },
    PAYMENT_PLAN_DISBURSEMENT_UNLINKED: { label: 'Gỡ giải ngân', tone: 'reverse', sensitive: true },
    DOCUMENT_SIGNED: { label: 'Ký số', tone: 'approve' },
    DOCUMENT_SIGN_FAILED: { label: 'Ký số không thành công', tone: 'security', sensitive: true },
    SIGNING_ENVIRONMENT_SWITCHED: { label: 'Chuyển môi trường ký số', tone: 'security', sensitive: true },
}

/** Hành động ghi theo kiểu cũ (chưa có entityType) → đối tượng. */
export const ACTION_ENTITY: Record<string, string> = {
    DOCUMENT_SIGNED: 'SIGNED_DOCUMENT',
    DOCUMENT_SIGN_FAILED: 'SIGNED_DOCUMENT',
    SIGNING_ENVIRONMENT_SWITCHED: 'SIGNING_SETTINGS',
    COMMERCIAL_PAYMENT_RECONCILED: 'BANK_RECONCILIATION',
    COMMERCIAL_PAYMENT_RECONCILIATION_REVERSED: 'BANK_RECONCILIATION',
    GENERAL_PAYMENT_RECONCILED: 'BANK_RECONCILIATION',
    GENERAL_PAYMENT_RECONCILIATION_REVERSED: 'BANK_RECONCILIATION',
    GENERAL_PAYMENT_REQUEST_CANCELLED: 'PAYMENT_REQUEST',
    GENERAL_PAYMENT_REMOVED: 'PAYMENT_REQUEST',
    BANK_FEE_SPLIT: 'BANK_TXN',
    TERM_PAYMENT_BATCH_ITEM_UNMATCHED: 'TERM_PAYMENT_BATCH',
    TERM_PAYMENT_BATCH_CANCELLED: 'TERM_PAYMENT_BATCH',
    COMMERCIAL_PAYMENT_REMOVED: 'PAYMENT_REQUEST',
    PAYMENT_REQUEST_CANCELLED: 'PAYMENT_REQUEST',
    PAYMENT_PLAN_REVISED: 'PAYMENT_PLAN',
    PAYMENT_PLAN_DISBURSEMENT_LINKED: 'PAYMENT_PLAN',
    PAYMENT_PLAN_DISBURSEMENT_UNLINKED: 'PAYMENT_PLAN',
}

export const SENSITIVE_ACTIONS = Object.entries(AUDIT_ACTIONS)
    .filter(([, a]) => a.sensitive)
    .map(([k]) => k)

/** Mã cũ (@ModuleName dùng nhãn tiếng Việt) → mã đối tượng chuẩn. */
export const LEGACY_MODULE_ENTITY: Record<string, string> = {
    [MODULE_CODES.CUSTOMER]: 'CUSTOMER',
    [MODULE_CODES.CUSTOMER_GROUP]: 'CUSTOMER_GROUP',
    [MODULE_CODES.EMPLOYEE]: 'EMPLOYEE',
    [MODULE_CODES.DEPARTMENT]: 'DEPARTMENT',
    [MODULE_CODES.CONTRACT]: 'CONTRACT',
    [MODULE_CODES.CONTRACTTYPE]: 'CONTRACT_TYPE',
    [MODULE_CODES.USER]: 'USER',
}

export const entityLabel = (type?: string | null) => (type ? (AUDIT_ENTITIES[type]?.label ?? type) : '')
export const actionLabel = (action?: string | null) => (action ? (AUDIT_ACTIONS[action]?.label ?? action) : '')
