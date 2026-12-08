import { DepartmentType, PrismaClient } from '@prisma/client'
import { seedOperationsPermissions } from './03_operations_permissions.seed'
import { seedSalesPermissions } from './04_sales_permissions.seed'

/**
 * Cơ cấu tổ chức theo sơ đồ công ty (Ban giám đốc → phòng → bộ phận → chi nhánh) và bộ vai trò
 * tương ứng. Chạy lại nhiều lần được:
 * - Phòng ban đã có thì cập nhật tại chỗ (giữ id nên nhân viên đã gán không mất), tìm theo mã mới,
 *   rồi theo tên cũ trong `aliases`. Phòng ban không có trong sơ đồ thì để nguyên.
 * - Vai trò chỉ được THÊM quyền, không gỡ quyền đã cấp tay trên màn phân quyền.
 *
 * Chạy riêng (không đụng tài khoản admin như prisma/seed.ts): npx ts-node prisma/05_org_structure.seed.ts
 */

type DeptSpec = {
    code: string
    name: string
    type: DepartmentType
    aliases?: string[]
    children?: DeptSpec[]
}

const ORG_CHART: DeptSpec = {
    code: 'BGD',
    name: 'Ban Giám đốc',
    type: 'board',
    aliases: ['Giám đốc', 'Ban giám đốc'],
    children: [
        {
            code: 'KD',
            name: 'Phòng Kinh doanh',
            type: 'office',
            aliases: ['Kinh doanh'],
            children: [
                { code: 'KD-MH', name: 'Mua hàng', type: 'group' },
                { code: 'KD-BB', name: 'Bán buôn', type: 'group' },
                {
                    code: 'KD-BL',
                    name: 'Bán lẻ',
                    type: 'group',
                    children: [
                        { code: 'KD-BL-TH', name: 'Chi nhánh Thanh Hóa', type: 'branch', aliases: ['Thanh Hóa'] },
                        { code: 'KD-BL-HP', name: 'Chi nhánh Hải Phòng', type: 'branch', aliases: ['Hải Phòng'] },
                    ],
                },
            ],
        },
        {
            code: 'VH',
            name: 'Phòng Vận hành',
            type: 'office',
            aliases: ['Vận hành'],
            children: [
                { code: 'VH-KGD', name: 'Kho & Giám định', type: 'group', aliases: ['Kho', 'Kho và giám định'] },
                { code: 'VH-TX', name: 'Tàu & Xe', type: 'group', aliases: ['Tàu và xe'] },
            ],
        },
        {
            code: 'TCKT',
            name: 'Phòng Tài chính kế toán',
            type: 'office',
            aliases: ['Kế toán', 'Tài chính', 'Phòng Tài chính', 'Phòng Kế toán', 'Tài chính kế toán'],
            children: [
                { code: 'TCKT-NH', name: 'Ngân hàng', type: 'group' },
                { code: 'TCKT-QUY', name: 'Quỹ', type: 'group' },
                { code: 'TCKT-CN', name: 'Công nợ', type: 'group' },
                { code: 'TCKT-TH', name: 'Tổng hợp', type: 'group' },
            ],
        },
        {
            code: 'HCNS',
            name: 'Phòng Hành chính nhân sự',
            type: 'office',
            aliases: ['HCNS', 'Hành chính nhân sự', 'Phòng HCNS'],
            children: [
                { code: 'HCNS-NS', name: 'Nhân sự', type: 'group' },
                { code: 'HCNS-HC', name: 'Hành chính', type: 'group' },
                { code: 'HCNS-LX', name: 'Lái xe văn phòng', type: 'group', aliases: ['Lái xe VP'] },
            ],
        },
        { code: 'PC', name: 'Phòng Pháp chế', type: 'office', aliases: ['Pháp chế'] },
        {
            code: 'CNTT',
            name: 'Phòng Công nghệ thông tin',
            type: 'office',
            aliases: ['IT', 'Công nghệ thông tin', 'Phòng IT'],
        },
    ],
}

// Quyền xem danh mục dùng chung cho mọi vai trò nghiệp vụ.
const CATALOG_VIEW = ['customers.view', 'products.view', 'price_bulletins.view', 'contracts.view']

const SALES_STAFF = [
    'sales.view',
    'sales.create',
    'sales.update',
    'sales.delete',
    'sales.submit',
    'sales.recall',
    'sales.cancel',
    'sales.withdraw.create',
    'sales.reconcile',
    'sales.quickentry.use',
    'sales.alias.manage',
    'sales.invoice.view',
    'sales.receivable.view',
    'sales.document.track',
    'customers.create',
    'customers.update',
]

const WAREHOUSE_STAFF = [
    'operations.view',
    'operations.warehouse.manage',
    'sales.delivery.confirm',
    'sales.delivery.return',
    'purchases.view',
]

const ACCOUNTING_VIEW = ['sales.view', 'sales.invoice.view', 'sales.receivable.view', 'purchases.view', 'banking.view']

type RoleSpec = {
    code: string
    /** Mã cũ của cùng vai trò, đổi sang `code` nếu mã mới chưa có. */
    previousCodes?: string[]
    name: string
    desc: string
    permissions: string[]
}

const ROLES: RoleSpec[] = [
    // Ban Giám đốc
    {
        code: 'director',
        name: 'Giám đốc',
        desc: 'Ban Giám đốc: xem toàn bộ, duyệt đơn mua, duyệt chi, ký số tài liệu đơn bán',
        permissions: [
            ...CATALOG_VIEW,
            'purchases.view',
            'purchases.approve',
            'purchases.reject',
            'purchases.payment_requests.approve',
            'banking.view',
            'sales.view',
            'sales.sign',
            'sales.invoice.view',
            'sales.receivable.view',
            'sales.profitability.view',
            'operations.view',
            'employees.view',
            'departments.view',
            'system.opening_balances.view',
        ],
    },
    {
        code: 'deputy-director',
        name: 'Phó giám đốc',
        desc: 'Ban Giám đốc, phụ trách Phòng Kinh doanh: xem toàn bộ, duyệt đơn mua, duyệt giá và ngoại lệ đơn bán',
        permissions: [
            ...CATALOG_VIEW,
            'purchases.view',
            'purchases.approve',
            'purchases.reject',
            'banking.view',
            'sales.view',
            'sales.approve_price',
            'sales.approve_exception',
            'sales.oversell',
            'sales.invoice.view',
            'sales.receivable.view',
            'sales.profitability.view',
            'operations.view',
            'employees.view',
            'departments.view',
        ],
    },

    // Phòng Kinh doanh
    {
        code: 'sale-admin',
        name: 'Trưởng phòng kinh doanh',
        desc: 'Phòng Kinh doanh: duyệt đơn bán, giá, ngoại lệ, bán vượt; hạn mức bán; bảng giá, chiết khấu; duyệt đơn mua',
        permissions: [
            ...CATALOG_VIEW,
            ...SALES_STAFF,
            'sales.approve_order',
            'sales.approve_price',
            'sales.approve_exception',
            'sales.oversell',
            'sales.quota_manage',
            'sales.discount.manage',
            'sales.profitability.view',
            'price_bulletins.create',
            'price_bulletins.update',
            'price_bulletins.import',
            'products.create',
            'products.update',
            'contracts.create',
            'contracts.update',
            'purchases.view',
            'purchases.approve',
            'purchases.reject',
            'operations.view',
        ],
    },
    {
        code: 'purchasing',
        previousCodes: ['accountant-purchasing'],
        name: 'Mua hàng',
        desc: 'Phòng Kinh doanh - bộ phận Mua hàng: đơn mua, đề nghị thanh toán, nhà cung cấp, hợp đồng mua',
        permissions: [
            ...CATALOG_VIEW,
            'purchases.view',
            'purchases.create',
            'purchases.update',
            'purchases.cancel',
            'purchases.print',
            'customers.create',
            'customers.update',
            'products.create',
            'products.update',
            'contracts.create',
            'contracts.update',
            'contracts.import',
            'operations.view',
        ],
    },
    {
        code: 'sale',
        name: 'Kinh doanh',
        desc: 'Phòng Kinh doanh - Bán buôn, Bán lẻ và chi nhánh: lập đơn bán, rút lô, đối soát giao hàng',
        permissions: [...CATALOG_VIEW, ...SALES_STAFF],
    },

    // Phòng Vận hành
    {
        code: 'operation-admin',
        name: 'Trưởng phòng vận hành',
        desc: 'Phòng Vận hành: toàn bộ kho, giám định, tàu, xe; điều chỉnh lệnh xuất; đưa chi phí vào giá vốn TERM',
        permissions: [
            ...CATALOG_VIEW,
            ...WAREHOUSE_STAFF,
            'operations.charter.manage',
            'operations.road.manage',
            'operations.partners.manage',
            'operations.term_costs.post',
            'operations.charter.vessel_documents.override',
            'sales.delivery.void',
        ],
    },
    {
        code: 'warehouse-admin',
        name: 'Quản lý kho & giám định',
        desc: 'Phòng Vận hành - Kho & Giám định: nhập, xuất, chuyển kho, mở xuất, điều chỉnh lệnh xuất',
        permissions: [...CATALOG_VIEW, ...WAREHOUSE_STAFF, 'sales.delivery.void'],
    },
    {
        code: 'warehouse-staff',
        name: 'Nhân viên kho & giám định',
        desc: 'Phòng Vận hành - Kho & Giám định: nhập kho, xác nhận hoặc trả lại lệnh xuất',
        permissions: [...CATALOG_VIEW, ...WAREHOUSE_STAFF],
    },
    {
        code: 'transport',
        name: 'Điều phối tàu & xe',
        desc: 'Phòng Vận hành - Tàu & Xe: thuê tàu, bảo hiểm, giám định, điều xe, đối tác vận tải',
        permissions: [
            ...CATALOG_VIEW,
            'operations.view',
            'operations.charter.manage',
            'operations.road.manage',
            'operations.partners.manage',
            'purchases.view',
        ],
    },

    // Phòng Tài chính kế toán
    {
        code: 'accountant-admin',
        name: 'Kế toán trưởng',
        desc: 'Phòng Tài chính kế toán: ngân hàng, hóa đơn, công nợ, tín dụng, số dư đầu kỳ, giá vốn',
        permissions: [
            ...CATALOG_VIEW,
            ...ACCOUNTING_VIEW,
            'banking.create',
            'banking.update',
            'banking.delete',
            'purchases.print',
            'sales.invoice.issue',
            'sales.invoice.credit_override',
            'sales.receivable.allocate',
            'sales.credit.manage',
            'sales.approve_credit',
            'sales.profitability.view',
            'sales.document.track',
            'sales.document.confirm',
            'system.opening_balances.view',
            'system.opening_balances.manage',
            'system.opening_balances.post',
            'operations.view',
            'operations.term_costs.post',
            'operations.payment_requests.approve',
        ],
    },
    {
        code: 'accountant-general',
        name: 'Kế toán tổng hợp',
        desc: 'Phòng Tài chính kế toán - Tổng hợp: hóa đơn bán, số dư đầu kỳ, giá vốn, báo cáo lãi lỗ',
        permissions: [
            ...CATALOG_VIEW,
            ...ACCOUNTING_VIEW,
            'sales.invoice.issue',
            'sales.profitability.view',
            'sales.document.track',
            'sales.document.confirm',
            'system.opening_balances.view',
            'system.opening_balances.manage',
            'operations.view',
            'operations.term_costs.post',
        ],
    },
    {
        code: 'accountant-bank',
        name: 'Kế toán ngân hàng',
        desc: 'Phòng Tài chính kế toán - Ngân hàng: thu, chi, sao kê, đối trừ tiền về',
        permissions: [
            ...CATALOG_VIEW,
            ...ACCOUNTING_VIEW,
            'banking.create',
            'banking.update',
            'banking.delete',
            'sales.receivable.allocate',
        ],
    },
    {
        code: 'cashier',
        name: 'Thủ quỹ',
        desc: 'Phòng Tài chính kế toán - Quỹ: ghi nhận thu tiền, xem công nợ',
        permissions: ['customers.view', 'banking.view', 'banking.create', 'sales.view', 'sales.receivable.view'],
    },
    {
        code: 'accountant-debt',
        previousCodes: ['accountant-sale'],
        name: 'Kế toán công nợ',
        desc: 'Phòng Tài chính kế toán - Công nợ: hóa đơn bán, công nợ phải thu, hạn mức tín dụng, duyệt tín dụng đơn bán',
        permissions: [
            ...CATALOG_VIEW,
            ...ACCOUNTING_VIEW,
            'sales.invoice.issue',
            'sales.invoice.credit_override',
            'sales.receivable.allocate',
            'sales.credit.manage',
            'sales.approve_credit',
            'sales.document.track',
            'sales.document.confirm',
            'system.opening_balances.view',
            'system.opening_balances.manage',
        ],
    },

    // Phòng Hành chính nhân sự
    {
        code: 'hr-admin',
        name: 'Trưởng phòng hành chính nhân sự',
        desc: 'Phòng Hành chính nhân sự: hồ sơ nhân sự, cơ cấu phòng ban',
        permissions: [
            'employees.view',
            'employees.create',
            'employees.update',
            'employees.delete',
            'departments.view',
            'departments.create',
            'departments.update',
            'departments.delete',
        ],
    },
    {
        code: 'hr',
        name: 'Nhân viên hành chính nhân sự',
        desc: 'Phòng Hành chính nhân sự - Nhân sự, Hành chính: cập nhật hồ sơ nhân sự',
        permissions: ['employees.view', 'employees.create', 'employees.update', 'departments.view'],
    },

    // Phòng Pháp chế
    {
        code: 'legal-admin',
        name: 'Trưởng phòng pháp chế',
        desc: 'Phòng Pháp chế: hợp đồng mua, bán, thuê tàu; hồ sơ khách hàng, nhà cung cấp',
        permissions: [
            ...CATALOG_VIEW,
            'contracts.create',
            'contracts.update',
            'contracts.delete',
            'contracts.import',
            'customers.create',
            'customers.update',
            'purchases.view',
            'sales.view',
        ],
    },

    // Phòng Công nghệ thông tin: vai trò system-admin (toàn quyền) do prisma/seed.ts tạo.
]

const normalize = (text: string) =>
    text
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/đ/gi, 'd')
        .replace(/&/g, ' va ')
        .replace(/[^a-z0-9]+/gi, ' ')
        .trim()
        .toLowerCase()

async function seedDepartments(db: PrismaClient) {
    const existing = await db.department.findMany({
        where: { deletedAt: null },
        select: { id: true, code: true, name: true },
    })
    const claimed = new Set<string>()
    const summary: string[] = []

    const findExisting = (spec: DeptSpec) => {
        const byCode = existing.find((d) => d.code === spec.code && !claimed.has(d.id))
        if (byCode) return byCode
        const names = new Set([spec.name, ...(spec.aliases ?? [])].map(normalize))
        return existing.find((d) => !claimed.has(d.id) && names.has(normalize(d.name)))
    }

    const upsert = async (spec: DeptSpec, parentId: string | null) => {
        const found = findExisting(spec)
        const data = { code: spec.code, name: spec.name, type: spec.type, parentId }
        const row = found
            ? await db.department.update({ where: { id: found.id }, data, select: { id: true } })
            : await db.department.create({ data, select: { id: true } })
        claimed.add(row.id)
        summary.push(`${found ? 'cập nhật' : 'tạo mới'} ${spec.code} ${spec.name}${found && found.name !== spec.name ? ` (trước: ${found.code} ${found.name})` : ''}`)
        for (const child of spec.children ?? []) await upsert(child, row.id)
    }

    await upsert(ORG_CHART, null)

    const untouched = existing.filter((d) => !claimed.has(d.id)).map((d) => `${d.code} ${d.name}`)
    return { summary, untouched }
}

async function seedRoles(db: PrismaClient) {
    const catalog = await db.permission.findMany({ select: { id: true, code: true } })
    const permissionIds = new Map(catalog.map((p) => [p.code, p.id]))
    const summary: string[] = []

    for (const spec of ROLES) {
        const missing = spec.permissions.filter((code) => !permissionIds.has(code))
        if (missing.length) throw new Error(`Vai trò ${spec.code} dùng quyền chưa có: ${missing.join(', ')}`)

        let role = await db.role.findUnique({ where: { code: spec.code }, select: { id: true } })
        if (!role && spec.previousCodes?.length) {
            const previous = await db.role.findFirst({ where: { code: { in: spec.previousCodes } }, select: { id: true } })
            if (previous) role = await db.role.update({ where: { id: previous.id }, data: { code: spec.code }, select: { id: true } })
        }
        role = role
            ? await db.role.update({ where: { id: role.id }, data: { name: spec.name, desc: spec.desc }, select: { id: true } })
            : await db.role.create({ data: { code: spec.code, name: spec.name, desc: spec.desc }, select: { id: true } })

        const added = await db.rolePermission.createMany({
            data: [...new Set(spec.permissions)].map((code) => ({ roleId: role.id, permissionId: permissionIds.get(code)! })),
            skipDuplicates: true,
        })
        summary.push(`${spec.code} (${spec.name}): +${added.count} quyền`)
    }
    return summary
}

// Cơ sở / tòa nhà để chọn chỗ ngồi của nhân viên (trước đây màn hình gán cứng 2 mã không có trong DB).
const SITES = [
    { code: 'TH', name: 'Thanh Hóa' },
    { code: 'HP', name: 'Hải Phòng' },
]

async function seedSites(db: PrismaClient) {
    for (const site of SITES) await db.site.upsert({ where: { code: site.code }, update: {}, create: site })
    return SITES.map((site) => `${site.code} ${site.name}`)
}

export async function seedOrgStructure(db: PrismaClient) {
    const departments = await seedDepartments(db)
    const roles = await seedRoles(db)
    const sites = await seedSites(db)
    return { departments, roles, sites }
}

if (require.main === module) {
    const prisma = new PrismaClient()
    // Chạy riêng (vd. trên production) thì nạp trước các quyền mới để danh mục đủ mã.
    seedOperationsPermissions(prisma)
        .then(() => seedSalesPermissions(prisma))
        .then(() => seedOrgStructure(prisma))
        .then((result) => console.log(JSON.stringify(result, null, 2)))
        .catch((error) => {
            console.error(error)
            process.exitCode = 1
        })
        .finally(() => prisma.$disconnect())
}
