import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { CustomerListQueryDto } from './dto/customer-list-query.dto'
import { CreateCustomerDto } from './dto/create-customer.dto'
import { UpdateCustomerDto } from './dto/update-customer.dto'
import { BulkUpdateCustomersDto } from './dto/bulk-update-customers.dto'
import { OperationalPartyRole, PartyRoleType, Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import dayjs from 'dayjs'
import { CustomerSelectQueryDto } from './dto/customer-select-query.dto'
import { CustomerListRole } from './dto/customer-list-query.dto'
import { CustomerSelectRole } from './dto/customer-select-query.dto'
import { UpdateCustomerPurchaseDefaultsDto } from './dto/update-customer-purchase-defaults.dto'
import {
    derivedRolesOf,
    merchantCodeOf,
    merchantRoleWhere,
    normalizeMerchantCode,
    PARTY_ROLE_SELECT,
    PartyMerchantService,
} from './party-merchant.service'
import {
    CreatePartyBankAccountDto,
    PartyBankAccountInputDto,
    UpdatePartyBankAccountDto,
} from './dto/party-bank-account.dto'
import { OWNER_FIELDS, ownerEffectiveDates, ownerSnapshotKeys, recordOwnerChanges, vnToday, type OwnerSnapshot } from './customer-owner-history'

/** Người phụ trách hiện tại của một khách (đủ 4 vai trò). */
const ownerSnapshot = (party: OwnerSnapshot): OwnerSnapshot =>
    Object.fromEntries(ownerSnapshotKeys.map((key) => [key, party[key] ?? null])) as OwnerSnapshot

/** Một dòng tài khoản ngân hàng đã được chuẩn hóa, sẵn sàng ghi xuống DB. */
type NormalizedBankAccount = {
    id?: string
    bankName: string
    bankCode: string | null
    accountNo: string
    accountName: string
    isDefault: boolean
    isActive: boolean
}

@Injectable()
export class CustomersService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly merchants: PartyMerchantService,
    ) {}

    private readonly shipPartnerRoles = new Set<PartyRoleType>([
        PartyRoleType.SHIP_OWNER,
        PartyRoleType.SEA_CARRIER,
    ])

    private readonly businessRoles = new Set<PartyRoleType>([
        PartyRoleType.CUSTOMER,
        PartyRoleType.SUPPLIER,
        PartyRoleType.INTERNAL_COMPANY,
    ])

    private readonly merchantRoles = new Set<PartyRoleType>([PartyRoleType.MERCHANT])

    private toPartyRole(role: PartyRoleType): PartyRoleType {
        return role
    }

    private toOperationalRole(role: PartyRoleType): OperationalPartyRole | null {
        if (
            this.businessRoles.has(role) ||
            this.merchantRoles.has(role) ||
            role === PartyRoleType.INVENTORY_OWNER ||
            role === PartyRoleType.WAREHOUSE_OPERATOR ||
            role === PartyRoleType.WAREHOUSE_LESSOR
        ) {
            return null
        }
        return role === PartyRoleType.STORAGE_LESSOR
            ? OperationalPartyRole.STORAGE_LESSOR
            : (role as unknown as OperationalPartyRole)
    }

    private apiParty<T extends { roles: Array<{ role: PartyRoleType; merchantType?: { code: string } | null }>; customerRoles: unknown }>(party: T) {
        const { roles, customerRoles, ...data } = party
        const roleSet = new Set(roles.map((item) => item.role))
        return {
            ...data,
            roles: customerRoles,
            isCustomer: roleSet.has(PartyRoleType.CUSTOMER),
            isSupplier: roleSet.has(PartyRoleType.SUPPLIER),
            isInternal: roleSet.has(PartyRoleType.INTERNAL_COMPANY),
            /** Loại thương nhân đang áp dụng; null = đối tác dịch vụ. */
            merchantRole: merchantCodeOf(roles),
            partyType: roleSet.has(PartyRoleType.INTERNAL_COMPANY)
                ? 'INTERNAL'
                : roleSet.has(PartyRoleType.SUPPLIER)
                  ? 'SUPPLIER'
                  : 'CUSTOMER',
            partnerRoles: roles
                .map((item) => this.toOperationalRole(item.role))
                .filter((role): role is OperationalPartyRole => role != null),
        }
    }

    private normalizeNullableText(value?: string | null): string | null {
        const s = String(value ?? '').trim()
        return s ? s : null
    }

    /** Ngày loại thương nhân bắt đầu có hiệu lực; bỏ trống thì tính từ hôm nay. */
    private merchantEffectiveFrom(value?: string): Date {
        if (!value) return new Date()
        const day = new Date(value)
        if (Number.isNaN(day.getTime())) {
            throw new BadRequestException('Ngày áp dụng loại thương nhân không hợp lệ.')
        }
        return day
    }

    /**
     * Chuẩn hóa danh sách tài khoản ngân hàng: bỏ dòng trắng, chặn trùng số tài khoản,
     * và giữ đúng MỘT tài khoản mặc định — đề nghị thanh toán lấy tài khoản mặc định ra
     * điền sẵn nên hai dòng cùng đánh dấu sẽ cho kết quả tùy thứ tự đọc.
     */
    private normalizeBankAccounts(input?: PartyBankAccountInputDto[]): NormalizedBankAccount[] {
        const rows: NormalizedBankAccount[] = (input ?? [])
            .map((item) => ({
                id: item.id,
                bankName: String(item.bankName ?? '').trim(),
                bankCode: this.normalizeNullableText(item.bankCode),
                accountNo: String(item.accountNo ?? '').trim(),
                accountName: String(item.accountName ?? '').trim(),
                isDefault: item.isDefault ?? false,
                isActive: item.isActive ?? true,
            }))
            .filter((item) => item.accountNo && item.bankName)

        const seen = new Set<string>()
        for (const row of rows) {
            if (seen.has(row.accountNo)) {
                throw new BadRequestException(`Số tài khoản ${row.accountNo} bị khai trùng.`)
            }
            seen.add(row.accountNo)
            if (!row.accountName) row.accountName = row.bankName
        }

        const active = rows.filter((row) => row.isActive)
        const chosen = active.find((row) => row.isDefault) ?? active[0]
        for (const row of rows) row.isDefault = row === chosen
        return rows
    }

    /**
     * Đề nghị thanh toán trỏ vào tài khoản (onDelete: SetNull), nên xóa thẳng sẽ làm
     * chứng từ cũ mất thông tin thụ hưởng. Chỉ xóa khi chưa ai tham chiếu, còn lại
     * ngừng hoạt động để không xuất hiện trong ô chọn nữa.
     */
    private async retireBankAccount(tx: Prisma.TransactionClient, id: string) {
        const referenced = await tx.purchaseTermPaymentRequest.count({
            where: { beneficiaryBankAccountId: id },
        })
        if (referenced > 0) {
            await tx.partyBankAccount.update({
                where: { id },
                data: { isActive: false, isDefault: false },
            })
            return false
        }
        await tx.partyBankAccount.delete({ where: { id } })
        return true
    }

    /** Đồng bộ toàn bộ danh sách tài khoản của một đối tác theo đúng những gì form gửi lên. */
    private async syncBankAccounts(
        tx: Prisma.TransactionClient,
        partyId: string,
        rows: NormalizedBankAccount[],
    ) {
        const current = await tx.partyBankAccount.findMany({
            where: { partyId },
            select: { id: true, accountNo: true },
        })
        const keep = new Set(rows.map((row) => row.id).filter((id): id is string => Boolean(id)))

        // Gỡ trước rồi mới ghi, để số tài khoản vừa bỏ không chặn dòng mới trùng số.
        for (const existing of current) {
            if (keep.has(existing.id)) continue
            await this.retireBankAccount(tx, existing.id)
        }

        const remaining = await tx.partyBankAccount.findMany({
            where: { partyId },
            select: { id: true, accountNo: true },
        })
        for (const row of rows) {
            const { id, ...data } = row
            const target =
                (id && remaining.find((item) => item.id === id)) ||
                // Tài khoản cũ chỉ bị ngừng hoạt động vẫn giữ chỗ số tài khoản (unique
                // theo partyId+accountNo), nên khai lại chính số đó là dùng lại dòng cũ.
                remaining.find((item) => item.accountNo === data.accountNo)
            if (target) {
                await tx.partyBankAccount.update({ where: { id: target.id }, data })
            } else {
                await tx.partyBankAccount.create({ data: { partyId, ...data } })
            }
        }
    }

    /**
     * Đồng bộ vai trò đối tác. `preserve` là các vai trò do trục thương nhân quản lý
     * (loại thương nhân và CUSTOMER/SUPPLIER suy ra từ nó): chúng có ngày hiệu lực
     * riêng nên PartyMerchantService đóng/mở kỳ, ở đây chỉ được để yên.
     */
    private async syncPartyRoles(
        tx: Prisma.TransactionClient,
        partyId: string,
        roles: PartyRoleType[],
        preserve: PartyRoleType[] = [],
    ) {
        const preserved = new Set(preserve)
        const uniqueRoles = [...new Set(roles)].filter((role) => !preserved.has(role))
        const currentRoles = await tx.partyRole.findMany({
            where: { partyId, validTo: null },
            select: { id: true, role: true },
        })
        const hadShipRole = currentRoles.some((item) => this.shipPartnerRoles.has(item.role))
        const keepsShipRole = uniqueRoles.some((role) => this.shipPartnerRoles.has(role))

        if (hadShipRole && !keepsShipRole) {
            const activeVesselCount = await tx.vessel.count({ where: { ownerCustomerId: partyId, isActive: true } })
            if (activeVesselCount > 0) {
                throw new BadRequestException('Không thể bỏ vai trò chủ tàu khi đối tác vẫn còn tàu đang hoạt động.')
            }
        }

        const now = new Date()
        const untouchable = [...new Set([...uniqueRoles, ...preserved])]
        await tx.partyRole.updateMany({
            where: {
                partyId,
                validTo: null,
                ...(untouchable.length ? { role: { notIn: untouchable } } : {}),
            },
            data: { validTo: now },
        })
        for (const role of uniqueRoles) {
            if (currentRoles.some((item) => item.role === role)) continue
            await tx.partyRole.create({ data: { partyId, role, validFrom: now } })
        }
    }

    async list(query: CustomerListQueryDto) {
        const { keyword, code, name, taxCode, billingAddress, role, partyType, type, status, salesOwnerEmpId, accountingOwnerEmpId, documentOwnerEmpId, managerOwnerEmpId, page = 1, pageSize = 20 } = query

        const requestedRole = role
            ? role === CustomerListRole.INTERNAL
                ? PartyRoleType.INTERNAL_COMPANY
                : (role as unknown as PartyRoleType)
            : partyType
              ? partyType === 'INTERNAL'
                  ? PartyRoleType.INTERNAL_COMPANY
                  : (partyType as unknown as PartyRoleType)
              : null
        const whereRole: Prisma.PartyWhereInput = requestedRole
            ? { roles: { some: { role: requestedRole, validTo: null } } }
            : {}

        const where: Prisma.PartyWhereInput = {
            deletedAt: null,
            ...(keyword
                ? {
                      OR: [
                          { code: { contains: keyword, mode: 'insensitive' } },
                          { name: { contains: keyword, mode: 'insensitive' } },
                          { taxCode: { contains: keyword, mode: 'insensitive' } },
                          { contactPhone: { contains: keyword, mode: 'insensitive' } },
                      ],
                  }
                : {}),
            ...whereRole,
            ...(code?.trim() ? { code: { contains: code.trim(), mode: 'insensitive' as const } } : {}),
            ...(name?.trim() ? { name: { contains: name.trim(), mode: 'insensitive' as const } } : {}),
            ...(taxCode?.trim() ? { taxCode: { contains: taxCode.trim(), mode: 'insensitive' as const } } : {}),
            ...(billingAddress?.trim() ? { billingAddress: { contains: billingAddress.trim(), mode: 'insensitive' as const } } : {}),
            ...(type ? { type } : {}),
            ...(status ? { status } : {}),
            ...(salesOwnerEmpId ? { salesOwnerEmpId } : {}),
            ...(accountingOwnerEmpId ? { accountingOwnerEmpId } : {}),
            ...(documentOwnerEmpId ? { documentOwnerEmpId } : {}),
            ...(managerOwnerEmpId ? { managerOwnerEmpId } : {}),
        }

        const [items, total] = await this.prisma.$transaction([
            this.prisma.party.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * pageSize,
                take: pageSize,
                include: {
                    salesOwnerEmp: { select: { fullName: true } },
                    accountingOwnerEmp: { select: { fullName: true } },
                    documentOwnerEmp: { select: { fullName: true } },
                    managerOwnerEmp: { select: { fullName: true } },
                    roles: { where: { validTo: null }, select: PARTY_ROLE_SELECT },
                },
            }),
            this.prisma.party.count({ where }),
        ])

        const mapped = items.map((it) => ({
            ...this.apiParty(it),
            salesOwnerName: it.salesOwnerEmp?.fullName ?? null,
            accountingOwnerName: it.accountingOwnerEmp?.fullName ?? null,
            documentOwnerName: it.documentOwnerEmp?.fullName ?? null,
            managerOwnerName: it.managerOwnerEmp?.fullName ?? null,
        }))

        return { items: mapped, total, page, pageSize }
    }

    async select(query: CustomerSelectQueryDto) {
        const page = query.page ?? 1
        const pageSize = query.pageSize ?? 50
        const keyword = query.keyword?.trim()
        const partyType = query.partyType
        const role = query.role
        const effectiveAt = query.effectiveAt ? new Date(`${query.effectiveAt}T00:00:00`) : new Date()

        const where: Prisma.PartyWhereInput = { deletedAt: null }

        // Lọc theo chiều giao dịch xăng dầu: chỉ hiện đối tác đặt được chứng từ.
        if (role === CustomerSelectRole.PARTNER) {
            where.roles = {
                some: {
                    role: { in: [PartyRoleType.CUSTOMER, PartyRoleType.SUPPLIER] },
                    validTo: null,
                },
            }
        } else if (role === CustomerSelectRole.SELLABLE || role === CustomerSelectRole.PURCHASABLE) {
            Object.assign(
                where,
                this.merchants.tradableWhere(
                    role === CustomerSelectRole.SELLABLE ? 'SELL' : 'BUY',
                    effectiveAt,
                ),
            )
        } else {
            const requestedRole = role
                ? role === CustomerSelectRole.INTERNAL
                    ? PartyRoleType.INTERNAL_COMPANY
                    : (role as unknown as PartyRoleType)
                : partyType
                  ? partyType === 'INTERNAL'
                      ? PartyRoleType.INTERNAL_COMPANY
                      : (partyType as unknown as PartyRoleType)
                  : null
            if (requestedRole === PartyRoleType.SHIP_OWNER) {
                where.roles = {
                    some: { role: { in: [PartyRoleType.SHIP_OWNER, PartyRoleType.SEA_CARRIER] }, validTo: null },
                }
            } else if (requestedRole) {
                where.roles = { some: { role: requestedRole, validTo: null } }
            }
        }

        if (keyword) {
            where.OR = [
                { code: { contains: keyword, mode: 'insensitive' } },
                { name: { contains: keyword, mode: 'insensitive' } },
                { taxCode: { contains: keyword, mode: 'insensitive' } },
            ]
        }

        const [items, total] = await this.prisma.$transaction([
            this.prisma.party.findMany({
                where,
                orderBy: { name: 'asc' },
                skip: (page - 1) * pageSize,
                take: pageSize,
                select: {
                    id: true,
                    code: true,
                    name: true,
                    taxCode: true,
                    roles: {
                        where: {
                            ...merchantRoleWhere(),
                            validFrom: { lte: effectiveAt },
                            OR: [{ validTo: null }, { validTo: { gte: effectiveAt } }],
                        },
                        select: { merchantType: { select: { code: true } } },
                        orderBy: { validFrom: 'desc' },
                        take: 1,
                    },
                },
            }),
            this.prisma.party.count({ where }),
        ])

        return {
            items: items.map(({ roles, ...item }) => ({
                ...item,
                merchantRole: roles[0]?.merchantType?.code ?? null,
            })),
            total,
            page,
            pageSize,
        }
    }

    async generateCode(db: Prisma.TransactionClient | PrismaService = this.prisma) {
        const now = dayjs()
        const prefix = `C${now.format('YYYYMM')}`

        const existingCodes = await db.party.findMany({
            where: { code: { startsWith: prefix, mode: 'insensitive' } },
            select: { code: true },
        })

        let nextNumber = 1n
        for (const item of existingCodes) {
            const tail = item.code.slice(prefix.length)
            if (/^\d+$/.test(tail)) {
                const candidate = BigInt(tail) + 1n
                if (candidate > nextNumber) nextNumber = candidate
            }
        }

        const code = `${prefix}${String(nextNumber).padStart(4, '0')}`
        if (code.length > 50) throw new BadRequestException('Không thể tự sinh mã trong giới hạn 50 ký tự. Vui lòng nhập mã đối tác thủ công.')
        return { code }
    }

    // Create
    async create(dto: CreateCustomerDto, changedById?: string | null) {
        return this.prisma.$transaction(tx => this.createInTransaction(dto, tx, { changedById }), { timeout: 15_000 })
    }

    /** Shared by manual entry and the atomic Excel import. */
    async createInTransaction(
        dto: CreateCustomerDto,
        tx: Prisma.TransactionClient,
        options: { source?: 'CREATE' | 'IMPORT'; changedById?: string | null } = {},
    ) {
        await this.lockPartyWrites(tx)
        dto = this.normalizeRequiredFields(dto)
        let code = dto.code

        // Nếu FE không gửi code hoặc gửi rỗng → BE tự gen
        if (!code || !code.trim()) {
            const gen = await this.generateCode(tx)
            code = gen.code
        }
        code = code.trim()
        await this.assertUniqueParty(tx, code, dto.taxCode)

        const inferred = dto.partyType ?? 'CUSTOMER'

        const isCustomer = dto.isCustomer ?? inferred === 'CUSTOMER'
        const isSupplier = dto.isSupplier ?? inferred === 'SUPPLIER'
        const isInternal = dto.isInternal ?? inferred === 'INTERNAL'
        const partnerRoles = [...new Set(dto.partnerRoles ?? [])]
        // Chọn loại thương nhân là đủ — CUSTOMER/SUPPLIER suy ra từ đó, khỏi tick tay.
        // Trục thương nhân do PartyMerchantService mở kỳ vì nó cần ngày hiệu lực riêng.
        const merchantType = dto.merchantRole ? await this.merchants.typeByCode(dto.merchantRole, tx, true) : null
        const merchantRole = merchantType?.code ?? null
        const merchantManaged: PartyRoleType[] = merchantType
            ? [PartyRoleType.MERCHANT, ...derivedRolesOf(merchantType)]
            : []
        const bankAccounts = this.normalizeBankAccounts(dto.bankAccounts)

        const assignedRoles: PartyRoleType[] = [
            ...new Set([
                ...(isCustomer && !merchantRole ? [PartyRoleType.CUSTOMER] : []),
                ...(isSupplier && !merchantRole ? [PartyRoleType.SUPPLIER] : []),
                ...(isInternal ? [PartyRoleType.INTERNAL_COMPANY] : []),
                ...partnerRoles.map((role) => this.toPartyRole(role)),
            ]),
        ]

        if (!merchantRole && !assignedRoles.length) {
            throw new BadRequestException('Phải chọn ít nhất một vai trò đối tác.')
        }

        const data: Prisma.PartyCreateInput = {
            code,
            name: dto.name,
            taxCode: dto.taxCode,
            taxVerified: dto.taxVerified ?? false,
            taxSource: dto.taxSource,
            taxSyncedAt: dto.taxSyncedAt,
            ...(dto.groupId && { group: { connect: { id: dto.groupId } } }),
            ...(dto.documentOwnerEmpId && { documentOwnerEmp: { connect: { id: dto.documentOwnerEmpId } } }),
            ...(dto.managerOwnerEmpId && { managerOwnerEmp: { connect: { id: dto.managerOwnerEmpId } } }),
            billingAddress: dto.billingAddress,
            shippingAddress: dto.shippingAddress,
            contactEmail: dto.contactEmail,
            contactPhone: dto.contactPhone,
            // Bản sao của tài khoản mặc định, giữ lại cho các báo cáo và bản in cũ vẫn
            // đang đọc cột này. Nguồn thật là bảng PartyBankAccount.
            bankAccountNo: bankAccounts.find((item) => item.isDefault)?.accountNo ?? null,
            // creditLimit / paymentTermDays cố ý không nhận ở đây: màn Quản lý công nợ
            // mới được ghi chúng, vì nó có kiểm quyền, bắt lý do và ghi CreditLimitHistory.
            status: dto.status,
            note: dto.note,
            ...(dto.salesOwnerEmpId && {
                salesOwnerEmp: { connect: { id: dto.salesOwnerEmpId } },
            }),
            ...(dto.accountingOwnerEmpId && {
                accountingOwnerEmp: { connect: { id: dto.accountingOwnerEmpId } },
            }),
            ...(dto.legalOwnerEmpId && {
                legalOwnerEmp: { connect: { id: dto.legalOwnerEmpId } },
            }),
        }

        const created = await tx.party.create({ data })
        // Lịch sử người phụ trách: mốc đầu của khách mới.
        await recordOwnerChanges(tx, {
            partyId: created.id,
            before: null,
            after: ownerSnapshot(created),
            effectiveFrom: ownerEffectiveDates(dto.ownerEffectiveDates, dto.ownersEffectiveFrom),
            source: options.source ?? 'CREATE',
            changedById: options.changedById,
        })
        // Trục thương nhân mở kỳ trước, syncPartyRoles để yên các vai trò nó vừa mở.
        if (merchantRole) {
            await this.merchants.setMerchantRole(
                created.id,
                merchantRole,
                this.merchantEffectiveFrom(dto.merchantEffectiveFrom),
                tx,
            )
        }
        await this.syncPartyRoles(tx, created.id, assignedRoles, merchantManaged)
        if (bankAccounts.length) {
            await tx.partyBankAccount.createMany({
                data: bankAccounts.map(({ id: _id, ...row }) => ({ partyId: created.id, ...row })),
            })
        }
        const roles = await tx.partyRole.findMany({
            where: { partyId: created.id, validTo: null },
            select: PARTY_ROLE_SELECT,
        })
        return this.apiParty({ ...created, roles })
    }

    async lockPartyWrites(tx: Prisma.TransactionClient) {
        // All create/import/update paths use the same transaction-scoped lock.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(684931207)`
    }

    private normalizeRequiredFields<T extends { name?: string; taxCode?: string; billingAddress?: string }>(dto: T): T {
        const result = { ...dto }
        for (const [key, label] of [['name', 'Tên đối tác'], ['taxCode', 'Mã số thuế'], ['billingAddress', 'Địa chỉ xuất hóa đơn']] as const) {
            const value = result[key]
            if (typeof value !== 'string' || !value.trim()) throw new BadRequestException(`${label} là bắt buộc.`)
            result[key] = key === 'taxCode' ? value.replace(/[\s-]/g, '').toUpperCase() : value.trim()
            if (!result[key]) throw new BadRequestException(`${label} là bắt buộc.`)
        }
        return result
    }

    private async assertUniqueParty(tx: Prisma.TransactionClient, code: string | undefined, taxCode: string, excludeId?: string) {
        const matches = await tx.$queryRaw<Array<{ id: string; code: string; name: string }>>`
            SELECT id, code, name FROM "Party"
            WHERE (${code ?? null}::text IS NOT NULL AND lower(btrim(code)) = lower(${code ?? ''}))
               OR upper(regexp_replace(coalesce("taxCode", ''), '[[:space:]-]', '', 'g')) = ${taxCode}
        `
        const duplicate = matches.find(item => item.id !== excludeId)
        if (duplicate) throw new BadRequestException(`Mã đối tác hoặc mã số thuế đã tồn tại: ${duplicate.code} — ${duplicate.name}.`)
    }

    // Detail
    async detail(id: string) {
        const customer = await this.prisma.party.findFirst({
            where: { id, deletedAt: null },
            include: {
                roles: { where: { validTo: null }, select: PARTY_ROLE_SELECT },
                bankAccounts: { orderBy: [{ isActive: 'desc' }, { isDefault: 'desc' }, { createdAt: 'asc' }] },
            },
        })
        if (!customer) throw new NotFoundException('Không tìm thấy khách hàng')
        // Lịch sử loại thương nhân đi kèm hồ sơ: người dùng cần thấy kỳ nào áp dụng từ
        // khi nào trước khi đổi sang loại mới.
        const merchantHistory = await this.merchants.merchantHistory(id)
        return { ...this.apiParty(customer), merchantHistory }
    }

    // Update
    async update(id: string, dto: UpdateCustomerDto, changedById?: string | null) {
        return this.prisma.$transaction(tx => this.updateInTransaction(id, dto, tx, changedById), { timeout: 15_000 })
    }

    /**
     * Sửa nhiều: Phân loại thương nhân và Phụ trách & Quản lý. Mỗi đối tác đi qua đúng đường của form sửa
     * (kỳ phân loại, lịch sử người phụ trách), trong một transaction: một đối tác lỗi thì không đối tác nào bị đổi.
     */
    async bulkUpdate(dto: BulkUpdateCustomersDto, changedById?: string | null) {
        const add = dto.addPartnerRoles ?? []
        const remove = new Set(dto.removePartnerRoles ?? [])
        if (add.some((role) => remove.has(role))) throw new BadRequestException('Một vai trò không thể vừa thêm vừa bỏ.')
        const patch: UpdateCustomerDto = {
            ...(dto.merchantRole !== undefined && { merchantRole: dto.merchantRole, merchantEffectiveFrom: dto.merchantEffectiveFrom }),
            ...(dto.salesOwnerEmpId && { salesOwnerEmpId: dto.salesOwnerEmpId }),
            ...(dto.accountingOwnerEmpId && { accountingOwnerEmpId: dto.accountingOwnerEmpId }),
            ...(dto.legalOwnerEmpId && { legalOwnerEmpId: dto.legalOwnerEmpId }),
            ...(dto.documentOwnerEmpId !== undefined && { documentOwnerEmpId: dto.documentOwnerEmpId }),
            ...(dto.managerOwnerEmpId !== undefined && { managerOwnerEmpId: dto.managerOwnerEmpId }),
            ...(dto.ownerEffectiveDates && { ownerEffectiveDates: dto.ownerEffectiveDates }),
        }
        const changesRoles = add.length > 0 || remove.size > 0
        if (!changesRoles && Object.keys(patch).every((key) => key === 'ownerEffectiveDates' || key === 'merchantEffectiveFrom')) {
            throw new BadRequestException('Chưa chọn thông tin nào để cập nhật.')
        }

        return this.prisma.$transaction(async (tx) => {
            const parties = await tx.party.findMany({
                where: { id: { in: dto.ids }, deletedAt: null },
                select: { id: true, code: true, roles: { where: { validTo: null }, select: { role: true } } },
            })
            const missing = dto.ids.length - parties.length
            if (missing > 0) throw new NotFoundException(`Có ${missing} đối tác không còn tồn tại, hãy tải lại danh sách.`)
            for (const party of parties) {
                let partnerRoles: PartyRoleType[] | undefined
                if (changesRoles) {
                    const current = party.roles
                        .map((item) => this.toOperationalRole(item.role))
                        .filter((role): role is OperationalPartyRole => role != null) as unknown as PartyRoleType[]
                    partnerRoles = [...new Set([...current, ...add])].filter((role) => !remove.has(role))
                }
                try {
                    await this.updateInTransaction(party.id, { ...patch, ...(partnerRoles && { partnerRoles }) }, tx, changedById)
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    if (error instanceof NotFoundException) throw new NotFoundException(`${party.code}: ${message}`)
                    throw new BadRequestException(`${party.code}: ${message}`)
                }
            }
            return { updated: parties.length }
        }, { timeout: Math.max(15_000, dto.ids.length * 500) })
    }

    /** Dùng chung cho form sửa và nhập Excel (cập nhật hồ sơ đã có). */
    async updateInTransaction(id: string, dto: UpdateCustomerDto, tx: Prisma.TransactionClient, changedById?: string | null, source: 'EDIT' | 'IMPORT' = 'EDIT') {
        await this.lockPartyWrites(tx)
        const existing = await tx.party.findFirst({
            where: { id, deletedAt: null },
            include: { roles: { where: { validTo: null }, select: PARTY_ROLE_SELECT } },
        })
        if (!existing) throw new NotFoundException('Không tìm thấy khách hàng')

        dto = { ...dto, ...this.normalizeRequiredFields({
            name: dto.name === undefined ? existing.name : dto.name,
            taxCode: dto.taxCode === undefined ? existing.taxCode ?? undefined : dto.taxCode,
            billingAddress: dto.billingAddress === undefined ? existing.billingAddress ?? undefined : dto.billingAddress,
        }) }

        const activeRoleSet = new Set(existing.roles.map((item) => item.role))
        const inferred =
            dto.partyType ??
            (activeRoleSet.has(PartyRoleType.INTERNAL_COMPANY)
                ? 'INTERNAL'
                : activeRoleSet.has(PartyRoleType.SUPPLIER)
                  ? 'SUPPLIER'
                  : 'CUSTOMER')
        const nextIsCustomer =
            dto.isCustomer ?? (dto.partyType ? inferred === 'CUSTOMER' : activeRoleSet.has(PartyRoleType.CUSTOMER))
        const nextIsSupplier =
            dto.isSupplier ?? (dto.partyType ? inferred === 'SUPPLIER' : activeRoleSet.has(PartyRoleType.SUPPLIER))
        const nextIsInternal =
            dto.isInternal ??
            (dto.partyType ? inferred === 'INTERNAL' : activeRoleSet.has(PartyRoleType.INTERNAL_COMPANY))
        const currentPartnerRoles = existing.roles
            .map((item) => this.toOperationalRole(item.role))
            .filter((role): role is OperationalPartyRole => role != null)
        const nextPartnerRoles = dto.partnerRoles ?? currentPartnerRoles
        const currentMerchantRole = merchantCodeOf(existing.roles)
        const merchantRole = dto.merchantRole !== undefined ? (dto.merchantRole ? normalizeMerchantCode(dto.merchantRole) : null) : currentMerchantRole
        const merchantChanged = merchantRole !== currentMerchantRole
        // Loại mới phải còn dùng; giữ nguyên loại cũ (kể cả loại đã ngưng) thì vẫn lưu được hồ sơ.
        const merchantType = merchantRole ? await this.merchants.typeByCode(merchantRole, tx, merchantChanged) : null
        // Không gửi mảng = không đụng tới tài khoản ngân hàng; gửi mảng rỗng = xóa hết.
        const bankAccounts = dto.bankAccounts ? this.normalizeBankAccounts(dto.bankAccounts) : null

        /**
         * Vai trò do trục thương nhân quản SAU thay đổi: loại thương nhân mới và
         * CUSTOMER/SUPPLIER nó suy ra. syncPartyRoles phải để yên chúng vì kỳ hiệu lực
         * của chúng do PartyMerchantService đóng/mở theo ngày người dùng chọn.
         *
         * Tính theo loại MỚI chứ không phải loại cũ: khi người dùng bỏ loại thương nhân,
         * CUSTOMER/SUPPLIER quay về do các tick thủ công quyết định.
         */
        const merchantManaged: PartyRoleType[] = merchantType
            ? [PartyRoleType.MERCHANT, ...derivedRolesOf(merchantType)]
            : []

        const assignedRoles: PartyRoleType[] = [
            ...(nextIsCustomer && !merchantRole ? [PartyRoleType.CUSTOMER] : []),
            ...(nextIsSupplier && !merchantRole ? [PartyRoleType.SUPPLIER] : []),
            ...(nextIsInternal ? [PartyRoleType.INTERNAL_COMPANY] : []),
            ...nextPartnerRoles.map((role) => this.toPartyRole(role)),
        ]

        if (!merchantRole && !nextIsCustomer && !nextIsSupplier && !nextIsInternal && nextPartnerRoles.length === 0) {
            throw new BadRequestException('Phải chọn ít nhất một vai trò đối tác.')
        }

        const data: Prisma.PartyUpdateInput = {
            name: dto.name,
            taxCode: dto.taxCode,
            taxVerified: dto.taxVerified,
            taxSource: dto.taxSource,
            taxSyncedAt: dto.taxSyncedAt,

            ...(dto.groupId === null ? { group: { disconnect: true } } : dto.groupId ? { group: { connect: { id: dto.groupId } } } : {}),

            ...(dto.documentOwnerEmpId === null
                ? { documentOwnerEmp: { disconnect: true } }
                : dto.documentOwnerEmpId
                  ? { documentOwnerEmp: { connect: { id: dto.documentOwnerEmpId } } }
                  : {}),
            ...(dto.managerOwnerEmpId === null
                ? { managerOwnerEmp: { disconnect: true } }
                : dto.managerOwnerEmpId
                  ? { managerOwnerEmp: { connect: { id: dto.managerOwnerEmpId } } }
                  : {}),
            billingAddress: dto.billingAddress,
            shippingAddress: dto.shippingAddress,
            contactEmail: dto.contactEmail,
            contactPhone: dto.contactPhone,
            // Bản sao của tài khoản mặc định cho các báo cáo cũ; chỉ đụng tới khi form
            // thực sự gửi danh sách tài khoản lên.
            ...(bankAccounts
                ? { bankAccountNo: bankAccounts.find((item) => item.isDefault)?.accountNo ?? null }
                : {}),
            // creditLimit / paymentTermDays cố ý không nhận ở đây: màn Quản lý công nợ
            // mới được ghi chúng, vì nó có kiểm quyền, bắt lý do và ghi CreditLimitHistory.
            status: dto.status,
            note: dto.note,
            ...(dto.salesOwnerEmpId && {
                salesOwnerEmp: { connect: { id: dto.salesOwnerEmpId } },
            }),
            ...(dto.accountingOwnerEmpId && {
                accountingOwnerEmp: { connect: { id: dto.accountingOwnerEmpId } },
            }),
            ...(dto.legalOwnerEmpId && {
                legalOwnerEmp: { connect: { id: dto.legalOwnerEmpId } },
            }),
        }

        await this.assertUniqueParty(tx, undefined, dto.taxCode!, id)
        const updated = await tx.party.update({ where: { id }, data })
        // Đổi người phụ trách: ghi lịch sử kèm ngày áp dụng (tra lại người phụ trách của tháng cũ).
        await recordOwnerChanges(tx, {
            partyId: id,
            before: ownerSnapshot(existing),
            after: ownerSnapshot(updated),
            effectiveFrom: ownerEffectiveDates(dto.ownerEffectiveDates, dto.ownersEffectiveFrom),
            source,
            changedById,
        })
        // Trục thương nhân chạy TRƯỚC: đổi loại là mở một kỳ mới chứ không ghi đè, kỳ
        // cũ được đóng ngay trước ngày hiệu lực để chứng từ cũ vẫn tra ra đúng loại
        // của nó. Xong rồi syncPartyRoles mới xử lý phần vai trò còn lại, dựa trên
        // trạng thái đã chốt.
        if (merchantChanged) {
            await this.merchants.setMerchantRole(
                id,
                merchantRole,
                this.merchantEffectiveFrom(dto.merchantEffectiveFrom),
                tx,
            )
        }
        await this.syncPartyRoles(tx, id, assignedRoles, merchantManaged)
        if (bankAccounts) await this.syncBankAccounts(tx, id, bankAccounts)
        const roles = await tx.partyRole.findMany({
            where: { partyId: id, validTo: null },
            select: PARTY_ROLE_SELECT,
        })
        return this.apiParty({ ...updated, roles })
    }

    /**
     * Hủy một dòng lịch sử người phụ trách nhập nhầm (giữ lại để tra cứu, không còn được tính). Người phụ trách hiện tại
     * của khách trả về theo dòng còn hiệu lực mới nhất của vai trò đó. Các bộ chứng từ từ tháng áp dụng trở đi được bộ quét
     * làm mới lại.
     */
    async cancelOwnerChange(partyId: string, changeId: string, reason: string, userId?: string | null) {
        if (!reason?.trim()) throw new BadRequestException('Ghi rõ lý do hủy (VD: chọn nhầm người).')
        return this.prisma.$transaction(async (tx) => {
            const row = await tx.customerOwnerChange.findFirst({ where: { id: changeId, partyId } })
            if (!row) throw new NotFoundException('Không thấy dòng lịch sử này.')
            if (row.cancelledAt) throw new BadRequestException('Dòng này đã hủy rồi.')
            if (row.source === 'BACKFILL') throw new BadRequestException('Không hủy được mốc ban đầu — sửa người phụ trách kèm ngày áp dụng thay vì hủy.')
            await tx.customerOwnerChange.update({
                where: { id: row.id },
                data: { cancelledAt: new Date(), cancelledById: userId ?? null, cancelReason: reason.trim() },
            })
            // Người phụ trách hiện tại = dòng còn hiệu lực mới nhất (ngày áp dụng ≤ hôm nay) của vai trò này.
            const current = await tx.customerOwnerChange.findFirst({
                where: { partyId, role: row.role, cancelledAt: null, effectiveFrom: { lte: vnToday() } },
                orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
                select: { employeeId: true },
            })
            const field = OWNER_FIELDS[row.role]
            await tx.party.update({ where: { id: partyId }, data: { [field]: current?.employeeId ?? null } })
            return { role: row.role, currentEmployeeId: current?.employeeId ?? null }
        })
    }

    /** Lịch sử người phụ trách của một khách, mới nhất trước (kèm tên người phụ trách, người cũ, người đổi). */
    async ownerHistory(id: string) {
        const rows = await this.prisma.customerOwnerChange.findMany({
            where: { partyId: id },
            orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
            take: 200,
        })
        const employeeIds = [...new Set(rows.flatMap((row) => [row.employeeId, row.previousEmployeeId]).filter((v): v is string => !!v))]
        const userIds = [...new Set(rows.flatMap((row) => [row.changedById, row.cancelledById]).filter((v): v is string => !!v))]
        const [employees, users] = await Promise.all([
            this.prisma.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, fullName: true, code: true } }),
            this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, username: true, employee: { select: { fullName: true } } } }),
        ])
        const employee = new Map(employees.map((e) => [e.id, e.fullName ?? e.code]))
        const user = new Map(users.map((u) => [u.id, u.employee?.fullName || u.name || u.username]))
        return rows.map((row) => ({
            id: row.id,
            role: row.role,
            employeeId: row.employeeId,
            employeeName: row.employeeId ? (employee.get(row.employeeId) ?? null) : null,
            previousEmployeeName: row.previousEmployeeId ? (employee.get(row.previousEmployeeId) ?? null) : null,
            effectiveFrom: row.effectiveFrom.toISOString().slice(0, 10),
            source: row.source,
            changedBy: row.changedById ? (user.get(row.changedById) ?? null) : null,
            createdAt: row.createdAt,
            cancelledAt: row.cancelledAt,
            cancelledBy: row.cancelledById ? (user.get(row.cancelledById) ?? null) : null,
            cancelReason: row.cancelReason,
        }))
    }

    // Soft delete
    async remove(id: string) {
        const existing = await this.prisma.party.findFirst({
            where: { id, deletedAt: null },
        })
        if (!existing) throw new NotFoundException('Không tìm thấy khách hàng')

        const updated = await this.prisma.party.update({
            where: { id },
            data: { deletedAt: new Date() },
        })

        return updated
    }

    async overview(id: string) {
        const customer = await this.prisma.party.findUnique({
            where: { id },
            select: {
                id: true,
                code: true,
                name: true,
                taxCode: true,
                type: true,
                creditLimit: true,
                note: true,
                salesOwnerEmp: { select: { fullName: true } },
                accountingOwnerEmp: { select: { fullName: true } },
                legalOwnerEmp: { select: { fullName: true } },
                managerOwnerEmp: { select: { fullName: true } },
            },
        })

        if (!customer) {
            throw new NotFoundException('Customer not found')
        }

        const contracts = await this.prisma.contract.findMany({
            where: {
                customerId: id,
                deletedAt: null,
            },
            select: {
                id: true,
                code: true,
                name: true,
                startDate: true,
                endDate: true,
                status: true,
                paymentTermDays: true,
                creditLimitOverride: true,
                riskLevel: true,
                renewalOfId: true,
            },
            orderBy: {
                startDate: 'desc',
            },
        })

        return {
            id: customer.id,
            code: customer.code,
            name: customer.name,
            taxCode: customer.taxCode,
            type: customer.type,
            creditLimit: customer.creditLimit,
            note: customer.note,
            salesOwnerName: customer.salesOwnerEmp?.fullName ?? null,
            accountingOwnerName: customer.accountingOwnerEmp?.fullName ?? null,
            legalOwnerName: customer.legalOwnerEmp?.fullName ?? null,
            managerOwnerName: customer.managerOwnerEmp?.fullName ?? null,
            contracts,
        }
    }

    async getPurchaseDefaults(id: string) {
        const customer = await this.prisma.party.findUnique({
            where: { id },
            select: {
                id: true,
                code: true,
                name: true,
                defaultPurchaseContractNo: true,
                defaultDeliveryLocation: true,
                updatedAt: true,
            },
        })

        if (!customer) {
            throw new NotFoundException('CUSTOMER_NOT_FOUND')
        }

        return {
            id: customer.id,
            code: customer.code,
            name: customer.name,
            defaultPurchaseContractNo: customer?.defaultPurchaseContractNo,
            defaultDeliveryLocation: customer?.defaultDeliveryLocation,
            updatedAt: customer.updatedAt,
        }
    }

    async updatePurchaseDefaults(id: string, dto: UpdateCustomerPurchaseDefaultsDto) {
        const existing = await this.prisma.party.findUnique({
            where: { id },
            select: { id: true },
        })

        if (!existing) {
            throw new NotFoundException('CUSTOMER_NOT_FOUND')
        }

        const updated = await this.prisma.party.update({
            where: { id },
            data: {
                defaultPurchaseContractNo: dto.defaultPurchaseContractNo !== undefined ? this.normalizeNullableText(dto.defaultPurchaseContractNo) : undefined,
                defaultDeliveryLocation: dto.defaultDeliveryLocation !== undefined ? this.normalizeNullableText(dto.defaultDeliveryLocation) : undefined,
            },
            select: {
                id: true,
                code: true,
                name: true,
                defaultPurchaseContractNo: true,
                defaultDeliveryLocation: true,
                updatedAt: true,
            },
        })

        return {
            id: updated.id,
            code: updated.code,
            name: updated.name,
            defaultPurchaseContractNo: updated.defaultPurchaseContractNo,
            defaultDeliveryLocation: updated.defaultDeliveryLocation,
            updatedAt: updated.updatedAt,
        }
    }

    // ---- Tài khoản ngân hàng của đối tác ----

    private async assertPartyExists(partyId: string) {
        const party = await this.prisma.party.findFirst({
            where: { id: partyId, deletedAt: null },
            select: { id: true },
        })
        if (!party) throw new NotFoundException('Không tìm thấy đối tác')
    }

    /** Số tài khoản mặc định được nhân bản sang Party.bankAccountNo cho các báo cáo cũ đọc. */
    private async refreshLegacyBankAccountNo(tx: Prisma.TransactionClient, partyId: string) {
        const preferred = await tx.partyBankAccount.findFirst({
            where: { partyId, isActive: true },
            orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
            select: { accountNo: true },
        })
        await tx.party.update({
            where: { id: partyId },
            data: { bankAccountNo: preferred?.accountNo ?? null },
        })
    }

    /** Chỉ một tài khoản được làm mặc định cho mỗi đối tác. */
    private async clearOtherDefaults(tx: Prisma.TransactionClient, partyId: string, keepId: string) {
        await tx.partyBankAccount.updateMany({
            where: { partyId, isDefault: true, id: { not: keepId } },
            data: { isDefault: false },
        })
    }

    async listBankAccounts(partyId: string) {
        await this.assertPartyExists(partyId)
        return this.prisma.partyBankAccount.findMany({
            where: { partyId },
            orderBy: [{ isActive: 'desc' }, { isDefault: 'desc' }, { createdAt: 'asc' }],
        })
    }

    async createBankAccount(partyId: string, dto: CreatePartyBankAccountDto) {
        await this.assertPartyExists(partyId)
        const [row] = this.normalizeBankAccounts([dto])
        if (!row) throw new BadRequestException('Thiếu tên ngân hàng hoặc số tài khoản.')

        return this.prisma.$transaction(async (tx) => {
            const duplicate = await tx.partyBankAccount.findFirst({
                where: { partyId, accountNo: row.accountNo },
                select: { id: true },
            })
            if (duplicate) {
                throw new BadRequestException(`Số tài khoản ${row.accountNo} đã có trong hồ sơ.`)
            }
            // Tài khoản đầu tiên mặc nhiên là mặc định, nếu không đề nghị thanh toán sẽ
            // không có gì để điền sẵn.
            const existingCount = await tx.partyBankAccount.count({ where: { partyId, isActive: true } })
            const { id: _id, ...data } = row
            const created = await tx.partyBankAccount.create({
                data: { partyId, ...data, isDefault: data.isDefault || existingCount === 0 },
            })
            if (created.isDefault) await this.clearOtherDefaults(tx, partyId, created.id)
            await this.refreshLegacyBankAccountNo(tx, partyId)
            return created
        })
    }

    async updateBankAccount(partyId: string, accountId: string, dto: UpdatePartyBankAccountDto) {
        const existing = await this.prisma.partyBankAccount.findFirst({
            where: { id: accountId, partyId },
        })
        if (!existing) throw new NotFoundException('Không tìm thấy tài khoản ngân hàng')

        const accountNo = dto.accountNo?.trim()
        return this.prisma.$transaction(async (tx) => {
            if (accountNo && accountNo !== existing.accountNo) {
                const duplicate = await tx.partyBankAccount.findFirst({
                    where: { partyId, accountNo, id: { not: accountId } },
                    select: { id: true },
                })
                if (duplicate) {
                    throw new BadRequestException(`Số tài khoản ${accountNo} đã có trong hồ sơ.`)
                }
            }
            const updated = await tx.partyBankAccount.update({
                where: { id: accountId },
                data: {
                    bankName: dto.bankName?.trim(),
                    bankCode: dto.bankCode === undefined ? undefined : this.normalizeNullableText(dto.bankCode),
                    accountNo,
                    accountName: dto.accountName?.trim(),
                    isActive: dto.isActive,
                    // Tài khoản ngừng hoạt động không thể là mặc định.
                    isDefault: dto.isActive === false ? false : dto.isDefault,
                },
            })
            if (updated.isDefault) await this.clearOtherDefaults(tx, partyId, updated.id)
            await this.refreshLegacyBankAccountNo(tx, partyId)
            return updated
        })
    }

    async removeBankAccount(partyId: string, accountId: string) {
        const existing = await this.prisma.partyBankAccount.findFirst({
            where: { id: accountId, partyId },
            select: { id: true },
        })
        if (!existing) throw new NotFoundException('Không tìm thấy tài khoản ngân hàng')

        return this.prisma.$transaction(async (tx) => {
            const deleted = await this.retireBankAccount(tx, accountId)
            await this.refreshLegacyBankAccountNo(tx, partyId)
            return {
                deleted,
                message: deleted
                    ? 'Đã xóa tài khoản ngân hàng.'
                    : 'Tài khoản đã gắn với đề nghị thanh toán nên chỉ được ngừng sử dụng, không xóa.',
            }
        })
    }
}
