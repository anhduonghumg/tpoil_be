import { PartyRoleType, PrismaClient, ScopeType, WarehousePartyRole } from '@prisma/client'
import * as bcrypt from 'bcrypt'
import { PERMISSIONS } from '../src/common/auth/permissions.constant'
import { seedUsersPermissions } from './02_users_permissions.seed'
import { seedOperationsPermissions } from './03_operations_permissions.seed'
import { seedSalesPermissions } from './04_sales_permissions.seed'
import { seedOrgStructure } from './05_org_structure.seed'

const prisma = new PrismaClient()

const moduleNames: Record<keyof typeof PERMISSIONS, string> = {
    system: 'Hệ thống',
    contracts: 'Hợp đồng',
    customers: 'Khách hàng và nhà cung cấp',
    employees: 'Nhân sự',
    users: 'Tài khoản',
    roles: 'Vai trò và phân quyền',
    departments: 'Phòng ban',
    products: 'Sản phẩm',
    priceBulletins: 'Bảng giá',
    banking: 'Ngân hàng',
    purchases: 'Mua hàng',
    sales: 'Bán hàng',
    operations: 'Vận hành',
}

/**
 * Tên hiển thị trên màn phân quyền cho các quyền khai báo trong PERMISSIONS. Quyền có seed riêng
 * (users, operations, sales) đặt tên ở file seed của chúng. Thiếu ở đây thì tên rơi về mã quyền.
 * Giữ khớp với migration 20261023110000_permission_names.
 */
const permissionNames: Record<string, string> = {
    'system.rbac.admin': 'Toàn quyền quản trị hệ thống',
    'system.signing.configure': 'Cấu hình ký số HSM',
    'contracts.view': 'Xem hợp đồng',
    'contracts.create': 'Tạo hợp đồng',
    'contracts.update': 'Sửa hợp đồng',
    'contracts.delete': 'Xóa hợp đồng',
    'contracts.import': 'Nhập hợp đồng từ Excel',
    'customers.view': 'Xem khách hàng, nhà cung cấp',
    'customers.create': 'Tạo khách hàng, nhà cung cấp',
    'customers.update': 'Sửa khách hàng, nhà cung cấp',
    'customers.delete': 'Xóa khách hàng, nhà cung cấp',
    'employees.view': 'Xem hồ sơ nhân sự',
    'employees.create': 'Tạo hồ sơ nhân sự',
    'employees.update': 'Sửa hồ sơ nhân sự',
    'employees.delete': 'Xóa hồ sơ nhân sự',
    'roles.view': 'Xem vai trò',
    'roles.create': 'Tạo vai trò',
    'roles.update': 'Sửa vai trò',
    'roles.delete': 'Xóa vai trò',
    'roles.assign_permissions': 'Phân quyền cho vai trò',
    'departments.view': 'Xem phòng ban',
    'departments.create': 'Tạo phòng ban',
    'departments.update': 'Sửa phòng ban',
    'departments.delete': 'Xóa phòng ban',
    'products.view': 'Xem hàng hóa, dịch vụ',
    'products.create': 'Tạo hàng hóa, dịch vụ',
    'products.update': 'Sửa hàng hóa, dịch vụ',
    'products.delete': 'Xóa hàng hóa, dịch vụ',
    'price_bulletins.view': 'Xem bảng giá',
    'price_bulletins.create': 'Tạo bảng giá',
    'price_bulletins.update': 'Sửa bảng giá',
    'price_bulletins.delete': 'Xóa bảng giá',
    'price_bulletins.import': 'Nhập bảng giá từ file',
    'banking.view': 'Xem phân hệ ngân hàng',
    'banking.create': 'Tạo chứng từ thu, chi, sao kê',
    'banking.update': 'Lập kế hoạch và thực hiện chi',
    'banking.delete': 'Xóa, hủy chứng từ ngân hàng',
    'purchases.view': 'Xem phân hệ mua hàng',
    'purchases.input.view': 'Xem hóa đơn đầu vào mọi pháp nhân',
    'purchases.input.sync': 'Đồng bộ hóa đơn đầu vào mọi pháp nhân',
    'purchases.create': 'Tạo đơn mua, đề nghị thanh toán',
    'purchases.update': 'Sửa đơn mua',
    'purchases.cancel': 'Hủy đơn mua',
    'purchases.print': 'In đơn mua',
    'purchases.approve': 'Duyệt đơn mua',
    'purchases.reject': 'Từ chối đơn mua',
    'purchases.payment_requests.approve': 'Duyệt đề nghị thanh toán (giám đốc)',
}

async function seedPermissionCatalog() {
    for (const [moduleCode, permissions] of Object.entries(PERMISSIONS) as [keyof typeof PERMISSIONS, object][]) {
        const moduleRow = await prisma.module.upsert({
            where: { code: moduleCode },
            update: { name: moduleNames[moduleCode] },
            create: { code: moduleCode, name: moduleNames[moduleCode] },
        })
        for (const code of Object.values(permissions) as string[]) {
            await prisma.permission.upsert({
                where: { code },
                update: { moduleId: moduleRow.id, ...(permissionNames[code] ? { name: permissionNames[code] } : {}) },
                create: { code, name: permissionNames[code] ?? code, moduleId: moduleRow.id },
            })
        }
    }
}

async function ensurePartyRole(partyId: string, role: PartyRoleType) {
    const current = await prisma.partyRole.findFirst({
        where: { partyId, role, validTo: null },
        select: { id: true },
    })
    if (!current) await prisma.partyRole.create({ data: { partyId, role } })
}

async function main() {
    const adminRole = await prisma.role.upsert({
        where: { code: 'system-admin' },
        update: { name: 'Quản trị hệ thống', desc: 'Phòng Công nghệ thông tin: toàn quyền hệ thống' },
        create: { code: 'system-admin', name: 'Quản trị hệ thống', desc: 'Phòng Công nghệ thông tin: toàn quyền hệ thống' },
    })

    await seedPermissionCatalog()
    await seedUsersPermissions(prisma)
    await seedOperationsPermissions(prisma)
    await seedSalesPermissions(prisma)
    await seedOrgStructure(prisma)

    const allPermissions = await prisma.permission.findMany({ select: { id: true } })
    await prisma.rolePermission.createMany({
        data: allPermissions.map((permission) => ({
            roleId: adminRole.id,
            permissionId: permission.id,
        })),
        skipDuplicates: true,
    })

    const password = await bcrypt.hash(process.env.SEED_ADMIN_PASSWORD ?? 'admin@tpoil', 12)
    const admin = await prisma.user.upsert({
        where: { email: 'admin@tpoil.com' },
        update: { username: 'admin', password, name: 'Quản trị viên', isActive: true },
        create: {
            username: 'admin',
            email: 'admin@tpoil.com',
            password,
            name: 'Quản trị viên',
            isActive: true,
        },
    })

    const binding = await prisma.userRoleBinding.findFirst({
        where: { userId: admin.id, roleId: adminRole.id, scopeType: ScopeType.global, scopeId: null, endAt: null },
        select: { id: true },
    })
    if (!binding) {
        await prisma.userRoleBinding.create({
            data: {
                userId: admin.id,
                roleId: adminRole.id,
                scopeType: ScopeType.global,
                createdBy: admin.id,
            },
        })
    }

    const internalParty = await prisma.party.upsert({
        where: { code: 'TPOIL' },
        update: { name: 'TPOIL', masterStatus: 'ACTIVE', deletedAt: null },
        create: {
            code: 'TPOIL',
            name: 'TPOIL',
            customerRoles: [],
            masterStatus: 'ACTIVE',
        },
    })
    await ensurePartyRole(internalParty.id, PartyRoleType.INTERNAL_COMPANY)
    await ensurePartyRole(internalParty.id, PartyRoleType.INVENTORY_OWNER)

    const legalEntity = await prisma.legalEntity.upsert({
        where: { code: 'TPOIL' },
        update: { partyId: internalParty.id, baseCurrency: 'VND' },
        create: { code: 'TPOIL', partyId: internalParty.id, baseCurrency: 'VND' },
    })
    const warehouse = await prisma.warehouse.upsert({
        where: { legalEntityId_code: { legalEntityId: legalEntity.id, code: 'MAIN' } },
        update: { name: 'Kho chính TPOIL', status: 'ACTIVE' },
        create: {
            legalEntityId: legalEntity.id,
            code: 'MAIN',
            name: 'Kho chính TPOIL',
            status: 'ACTIVE',
        },
    })
    const assignment = await prisma.warehousePartyAssignment.findFirst({
        where: { warehouseId: warehouse.id, partyId: internalParty.id, role: WarehousePartyRole.OPERATOR, validTo: null },
        select: { id: true },
    })
    if (!assignment) {
        await prisma.warehousePartyAssignment.create({
            data: {
                warehouseId: warehouse.id,
                partyId: internalParty.id,
                role: WarehousePartyRole.OPERATOR,
                validFrom: new Date('2020-01-01T00:00:00.000Z'),
            },
        })
    }

    for (const region of [
        { code: 'VUNG_I', name: 'Vùng I' },
        { code: 'VUNG_II', name: 'Vùng II' },
    ]) {
        await prisma.priceRegion.upsert({
            where: { code: region.code },
            update: { name: region.name, isActive: true },
            create: { ...region, isActive: true },
        })
    }
}

main()
    .catch((error) => {
        console.error(error)
        process.exit(1)
    })
    .finally(async () => prisma.$disconnect())
