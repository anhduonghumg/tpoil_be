import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { Prisma } from '@prisma/client'
import { CreateEmployeeDto } from './dto/create-employee.dto'
import { UpdateEmployeeDto } from './dto/update-employee.dto'
import { AppException } from 'src/common/errors/app-exception'
import dayjs from 'dayjs'
import customParseFormat from 'dayjs/plugin/customParseFormat'
dayjs.extend(customParseFormat)

type RoleKey = 'manager' | 'director' | 'vp' | 'lead'

type BirthdayRow = {
    id: string
    full_name: string
    dob: Date | null
}

function normStr(v?: string) {
    return v?.toString().trim() || undefined
}
function normEmail(v?: string) {
    return v ? v.trim().toLowerCase() : undefined
}
function normPhoneVN(v?: string) {
    if (!v) return undefined
    let s = v.replace(/\s+/g, '')
    s = s.replace(/^\+84/, '0')
    return s
}

function normInt(v?: number | string | null) {
    if (v === undefined || v === null || v === '') return undefined
    const n = Number(v)
    return Number.isInteger(n) ? n : undefined
}

function toJsonString(v?: any) {
    if (!v) return undefined
    try {
        return JSON.stringify(v)
    } catch {
        return undefined
    }
}

/** Mã tự sinh dạng NV001, NV002…: lấy số lớn nhất trong các mã NV+số (kể cả nhân viên đã xóa) rồi cộng 1. */
async function nextEmployeeCode(tx: Prisma.TransactionClient) {
    const rows = await tx.$queryRaw<{ max: number | null }[]>`
        SELECT MAX(CAST(SUBSTRING(code FROM 3) AS INTEGER)) AS max FROM "Employee" WHERE code ~ '^NV[0-9]{1,9}$'`
    return `NV${String(Number(rows[0]?.max ?? 0) + 1).padStart(3, '0')}`
}

// function normalizeCitizen(citizen?: any) {
//     if (!citizen) return undefined
//     const fix = { ...citizen }
//     const fixDate = (v?: string) => {
//         if (!v) return undefined
//         const d = dayjs(v, ['DD-MM-YYYY', 'YYYY-MM-DD'], true)
//         // Trả về chuỗi ISO rút gọn, Prisma JSON an toàn
//         return d.isValid() ? d.format('YYYY-MM-DD') : v
//     }
//     fix.issuedDate = fixDate(fix.issuedDate)
//     fix.expiryDate = fixDate(fix.expiryDate)
//     return fix
// }

function parseDate(v?: string | Date | null): Date | undefined {
    if (!v) return undefined
    if (v instanceof Date) return v
    const d = dayjs(v, ['DD-MM-YYYY', 'YYYY-MM-DD'], true)
    return d.isValid() ? d.toDate() : undefined
}

function mapCreateInput(dto: CreateEmployeeDto): Prisma.EmployeeCreateInput {
    // JSON fields giữ nguyên; email/phone trim
    return {
        code: normStr(dto.code),
        fullName: normStr(dto.fullName),
        gender: dto.gender as any,
        dob: dto.dob,
        nationality: normStr(dto.nationality),
        maritalStatus: normStr(dto.maritalStatus),
        avatarUrl: normStr(dto.avatarUrl),

        workEmail: normEmail(dto.workEmail),
        personalEmail: normEmail(dto.personalEmail),
        phone: normPhoneVN(dto.phone),

        status: (dto.status as any) ?? 'active',
        joinedAt: dto.joinedAt,
        leftAt: dto.leftAt,

        title: normStr(dto.title),
        grade: normStr(dto.grade),
        floor: normInt(dto.floor),
        area: normStr(dto.area),
        desk: normStr(dto.desk),

        accessCardId: normStr(dto.accessCardId),

        citizen: dto.citizen ? (dto.citizen as any) : undefined,
        tax: dto.tax ? (dto.tax as any) : undefined,
        banking: dto.banking ? (dto.banking as any) : undefined,
        emergency: dto.emergency ? (dto.emergency as any) : undefined,
        addressPermanent: toJsonString(dto.addressPermanent),
        addressCurrent: toJsonString(dto.addressTemp),

        // relations
        user: undefined,
        site: dto.siteId ? { connect: { id: dto.siteId } } : undefined,
        manager: dto.managerId ? { connect: { id: dto.managerId } } : undefined,
    } as Prisma.EmployeeCreateInput
}

function mapUpdateInput(dto: UpdateEmployeeDto): Prisma.EmployeeUpdateInput {
    const base = mapCreateInput(dto as any)
    const { site, manager, ...rest } = base as any

    return {
        ...rest,
        dob: parseDate(dto.dob),
        joinedAt: parseDate(dto.joinedAt),
        leftAt: parseDate(dto.leftAt),
        // citizen: normalizeCitizen(dto.citizen),

        site: dto.siteId === undefined ? undefined : dto.siteId ? { connect: { id: dto.siteId } } : { disconnect: true },
        manager: dto.managerId === undefined ? undefined : dto.managerId ? { connect: { id: dto.managerId } } : { disconnect: true },
    } as Prisma.EmployeeUpdateInput
}

@Injectable()
export class EmployeesService {
    constructor(private prisma: PrismaService) {}

    private async validateRelations(
        tx: Prisma.TransactionClient,
        dto: Pick<CreateEmployeeDto, 'siteId' | 'managerId' | 'departmentId' | 'departmentIds'>,
    ) {
        if (dto.siteId) {
            const site = await tx.site.findUnique({ where: { id: dto.siteId }, select: { id: true } })
            if (!site) throw new NotFoundException('Không tìm thấy cơ sở/tòa nhà được chọn. Vui lòng chọn lại.')
        }

        if (dto.managerId) {
            const manager = await tx.employee.findFirst({
                where: { id: dto.managerId, deletedAt: null },
                select: { id: true },
            })
            if (!manager) throw new NotFoundException('Không tìm thấy quản lý được chọn.')
        }

        const departmentIds = dto.departmentIds ?? (dto.departmentId ? [dto.departmentId] : [])
        if (departmentIds.length) {
            const departments = await tx.department.findMany({
                where: { id: { in: departmentIds }, deletedAt: null },
                select: { id: true },
            })
            const found = new Set(departments.map((d) => d.id))
            const missing = departmentIds.filter((id) => !found.has(id))
            if (missing.length) throw new NotFoundException('Khong tim thay phong ban duoc chon')
        }
    }

    async list(params: {
        q?: string
        status?: 'active' | 'inactive' | 'probation' | 'suspended' | 'terminated'
        deptId?: string
        deptName?: string
        page?: number
        limit?: number
        sortBy?: string
        sortDir?: 'asc' | 'desc'
    }) {
        const { status, deptId } = params
        const q = params.q?.trim()
        const deptName = params.deptName?.trim()

        const page = Math.max(1, Number(params.page) || 1)
        const take = Math.min(100, Math.max(1, Number(params.limit) || 20))
        const skip = (page - 1) * take

        const where: Prisma.EmployeeWhereInput = {
            deletedAt: null,
            ...(status ? { status } : {}),
            ...(q
                ? {
                      OR: [
                          { fullName: { contains: q, mode: 'insensitive' } },
                          { code: { contains: q, mode: 'insensitive' } },
                          { workEmail: { contains: q, mode: 'insensitive' } },
                          { personalEmail: { contains: q, mode: 'insensitive' } },
                          { phone: { contains: q, mode: 'insensitive' } },
                      ],
                  }
                : {}),
            ...(deptId || deptName
                ? {
                      // lọc theo membership phòng ban
                      memberships: {
                          some: {
                              ...(deptId ? { departmentId: deptId } : {}),
                              ...(deptName ? { department: { name: { contains: deptName, mode: 'insensitive' } } } : {}),
                          },
                      },
                  }
                : {}),
        }

        const SORTABLE: Record<string, true> = {
            fullName: true,
        }

        const by = params.sortBy && SORTABLE[params.sortBy] ? params.sortBy : undefined
        const dir: Prisma.SortOrder = params.sortDir === 'desc' ? 'desc' : 'asc'
        // console.log('Sorting by', by, dir)
        const orderBy: Prisma.EmployeeOrderByWithRelationInput[] = by ? [{ [by]: dir } as any, { createdAt: 'desc' }] : [{ createdAt: 'desc' }]

        const [items, total] = await this.prisma.$transaction([
            this.prisma.employee.findMany({
                where,
                skip,
                take,
                orderBy,
                include: {
                    site: true,
                    manager: { select: { id: true, fullName: true } },
                    memberships: { include: { department: true } },
                },
            }),
            this.prisma.employee.count({ where }),
        ])

        return { items, total, page, limit: take }
    }

    async create(dto: CreateEmployeeDto) {
        const data = mapCreateInput(dto)
        const manualCode = normStr(dto.code)
        try {
            return await this.prisma.$transaction(async (tx) => {
                await this.validateRelations(tx, dto)
                if (!manualCode) {
                    // Khóa theo giao dịch để hai người tạo cùng lúc không lấy trùng số.
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('employee-code'))`
                }
                data.code = manualCode ?? (await nextEmployeeCode(tx))
                const emp = await tx.employee.create({ data })
                const deptIds = dto.departmentIds ?? (dto.departmentId ? [dto.departmentId] : [])
                if (deptIds && deptIds.length) {
                    await tx.employeeDepartment.createMany({
                        data: deptIds.map((d) => ({
                            employeeId: emp.id,
                            departmentId: d,
                        })),
                        skipDuplicates: true,
                    })
                }
                return emp
            })
        } catch (e: any) {
            return this.handlePrismaError(e)
        }
    }

    async update(id: string, dto: UpdateEmployeeDto) {
        const data = mapUpdateInput(dto) // dùng chung logic bạn đã viết

        try {
            return await this.prisma.$transaction(async (tx) => {
                // 1) Tồn tại & chưa bị soft-delete
                const current = await tx.employee.findFirst({ where: { id, deletedAt: null } })
                await this.validateRelations(tx, dto)
                if (!current) throw new AppException('NOT_FOUND', 'Không tìm thấy nhân viên')

                // 2) Update employee chính
                // console.log('Updating employee', id, data)
                const emp = await tx.employee.update({
                    where: { id },
                    data,
                })

                // 3) Đồng bộ memberships nếu client gửi departmentIds
                if (dto.departmentIds) {
                    const desired = dto.departmentIds
                    const cur = await tx.employeeDepartment.findMany({
                        where: { employeeId: id },
                        select: { departmentId: true },
                    })
                    const curIds = cur.map((x) => x.departmentId)

                    const toAdd = desired.filter((d) => !curIds.includes(d))
                    const toDel = curIds.filter((d) => !desired.includes(d))

                    if (toAdd.length) {
                        await tx.employeeDepartment.createMany({
                            data: toAdd.map((d) => ({ employeeId: id, departmentId: d })),
                            skipDuplicates: true,
                        })
                    }
                    if (toDel.length) {
                        await tx.employeeDepartment.deleteMany({
                            where: { employeeId: id, departmentId: { in: toDel } },
                        })
                    }
                }

                return emp
            })
        } catch (e: any) {
            return this.handlePrismaError(e)
        }
    }

    // ====== DELETE ONE ======
    async deleteOne(id: string) {
        const emp = await this.prisma.employee.findFirst({
            where: { id, deletedAt: null },
        })
        if (!emp) throw new AppException('NOT_FOUND', 'Không tìm thấy nhân viên')

        try {
            return await this.prisma.employee.update({
                where: { id },
                data: { deletedAt: new Date() },
            })
        } catch (e: any) {
            return this.handlePrismaError(e)
        }
    }

    // ====== DELETE MANY ======
    async deleteMany(ids: string[]) {
        if (!ids?.length) throw new AppException('VALIDATION_ERROR', 'Không có ID')
        try {
            return await this.prisma.$transaction(async (tx) => {
                const existing = await tx.employee.findMany({
                    where: { id: { in: ids }, deletedAt: null },
                    select: { id: true },
                })
                const foundIds = existing.map((x) => x.id)
                if (!foundIds.length) throw new AppException('NOT_FOUND', 'Không tìm thấy bản ghi hợp lệ')

                await tx.employee.updateMany({
                    where: { id: { in: foundIds } },
                    data: { deletedAt: new Date() },
                })

                return { count: foundIds.length, data: foundIds }
            })
        } catch (e: any) {
            return this.handlePrismaError(e)
        }
    }

    private handlePrismaError(e: any): never {
        if (e instanceof HttpException) throw e

        if (e?.code === 'P2002') {
            const field = e?.meta?.target?.[0] || 'unique'
            throw new ConflictException(`Trùng dữ liệu ở trường: ${field}`)
        }
        if (e?.code === 'P2025') {
            throw new NotFoundException('Khong tim thay ban ghi lien quan')
        }
        if (e?.code === 'P2025') {
            throw new NotFoundException('Không tìm thấy bản ghi:' + e)
        }
        throw new BadRequestException(e?.message || 'Lỗi dữ liệu')
    }

    private whereByRole(role: RoleKey): Prisma.EmployeeWhereInput {
        const ci = (s: string) => ({ title: { contains: s, mode: 'insensitive' as const } })
        switch (role) {
            case 'manager':
                return { OR: [ci('manager')] }
            case 'director':
                return { OR: [ci('director')] }
            case 'vp':
                return { OR: [ci('vp'), ci('vice president')] }
            case 'lead':
                return { OR: [ci('lead'), ci('leader')] }
        }
    }

    async listByRoles(roles?: RoleKey[]) {
        const roleList: RoleKey[] = roles && roles.length ? roles : ['manager', 'director', 'vp', 'lead']

        const where: Prisma.EmployeeWhereInput = {
            deletedAt: null,
            status: 'active',
            OR: roleList.map((r) => this.whereByRole(r)),
        }

        return this.prisma.employee.findMany({
            where,
            select: { id: true, fullName: true },
            orderBy: { fullName: 'asc' },
        })
    }

    async getById(id: string) {
        const emp = await this.prisma.employee.findFirst({
            where: { id, deletedAt: null },
            // include liên quan nếu cần:
            include: {
                // site: true,
                manager: { select: { id: true, fullName: true } },
                memberships: { select: { departmentId: true } },
            },
        })
        if (!emp) throw new AppException('NOT_FOUND', 'Không tìm thấy nhân viên')
        return emp
    }

    async birthdays(month?: number) {
        const now = new Date()
        const m = month ?? now.getMonth() + 1

        const rows = await this.prisma.$queryRaw<BirthdayRow[]>`
      SELECT e.id,
             e."fullName" AS full_name,
             e.dob        AS dob
      FROM "Employee" e
      WHERE e."deletedAt" IS NULL
        AND e.status IN ('active','probation','suspended')
        AND e.dob IS NOT NULL
        AND EXTRACT(MONTH FROM e.dob) = ${m}
      ORDER BY EXTRACT(DAY FROM e.dob) ASC, e."fullName" ASC
    `
        return {
            month: m,
            count: rows.length,
            items: rows.map((r) => ({
                id: r.id,
                fullName: r.full_name,
                dob: r.dob,
            })),
        }
    }

    // async select() {
    //     return await this.prisma.employee.findMany({
    //         where: {
    //             deletedAt: null,
    //             status: 'active',
    //         },
    //         select: {
    //             id: true,
    //             fullName: true,
    //         },
    //         orderBy: {
    //             fullName: 'asc',
    //         },
    //     })
    // }

    async select(dto: { keyword?: string; page: number; pageSize: number; departmentCode?: string }) {
        const page = Math.max(1, dto.page || 1)
        const take = Math.min(200, Math.max(1, dto.pageSize || 50))
        const skip = (page - 1) * take

        const where: Prisma.EmployeeWhereInput = {
            deletedAt: null,
            ...(dto.departmentCode ? { memberships: { some: { department: { deletedAt: null, OR: [{ code: dto.departmentCode }, { code: { startsWith: `${dto.departmentCode}-` } }] } } } } : {}),
            ...(dto.keyword
                ? {
                      OR: [{ fullName: { contains: dto.keyword, mode: 'insensitive' } }, { code: { contains: dto.keyword, mode: 'insensitive' } }],
                  }
                : {}),
        }

        const [total, items] = await Promise.all([
            this.prisma.employee.count({ where }),
            this.prisma.employee.findMany({
                where,
                skip,
                take,
                orderBy: { code: 'asc' },
                select: { id: true, fullName: true },
            }),
        ])

        return { items, total, page, pageSize: take }
    }
}
