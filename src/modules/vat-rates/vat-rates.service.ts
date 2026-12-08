import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma, VatRateKind } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { CreateVatRateDto } from './dto/create-vat-rate.dto'
import { UpdateVatRateDto } from './dto/update-vat-rate.dto'
import { CreateVatRatePeriodDto, UpdateVatRatePeriodDto } from './dto/vat-rate-period.dto'

@Injectable()
export class VatRatesService {
    constructor(private readonly prisma: PrismaService) {}

    async list(isActive?: string) {
        const where: Prisma.VatRateWhereInput = {}
        if (isActive !== undefined) where.isActive = isActive === 'true'
        return this.prisma.vatRate.findMany({ where, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })
    }

    async select() {
        return this.prisma.vatRate.findMany({
            where: { isActive: true },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        })
    }

    async create(dto: CreateVatRateDto) {
        const data = this.normalize(dto)
        try {
            return await this.prisma.$transaction(async (tx) => {
                if (data.isDefault) await tx.vatRate.updateMany({ data: { isDefault: false } })
                return tx.vatRate.create({ data })
            })
        } catch (error) {
            if (this.isUniqueError(error)) throw new ConflictException('VAT_RATE_NAME_EXISTS')
            throw error
        }
    }

    async update(id: string, dto: UpdateVatRateDto) {
        const current = await this.prisma.vatRate.findUnique({ where: { id } })
        if (!current) throw new NotFoundException('VAT_RATE_NOT_FOUND')

        // Cách gọi cũ chỉ bật/tắt isExempt: tắt = về thuế suất %, bật = giữ loại 0đ đang có (mặc định KCT).
        const kind =
            dto.kind ??
            (dto.isExempt === undefined
                ? current.kind
                : dto.isExempt
                  ? current.kind === VatRateKind.RATE ? VatRateKind.KCT : current.kind
                  : VatRateKind.RATE)
        const data = this.normalize({
            name: dto.name ?? current.name,
            kind,
            rate: dto.rate ?? Number(current.rate),
            isActive: dto.isActive ?? current.isActive,
            isDefault: dto.isDefault ?? current.isDefault,
            sortOrder: dto.sortOrder ?? current.sortOrder,
        })

        try {
            return await this.prisma.$transaction(async (tx) => {
                if (data.isDefault) await tx.vatRate.updateMany({ where: { id: { not: id } }, data: { isDefault: false } })
                return tx.vatRate.update({ where: { id }, data })
            })
        } catch (error) {
            if (this.isUniqueError(error)) throw new ConflictException('VAT_RATE_NAME_EXISTS')
            throw error
        }
    }

    async delete(id: string) {
        const found = await this.prisma.vatRate.findUnique({ where: { id }, select: { id: true } })
        if (!found) throw new NotFoundException('VAT_RATE_NOT_FOUND')
        const usedInHistory = await this.prisma.vatRatePeriod.count({ where: { vatRateId: id } })
        if (usedInHistory) {
            throw new BadRequestException({
                code: 'VAT_RATE_USED_IN_HISTORY',
                message: 'Mức thuế đã có trong lịch sử áp dụng, không xóa được. Có thể chuyển sang ngừng dùng.',
            })
        }
        await this.prisma.vatRate.delete({ where: { id } })
        return { id }
    }

    /* ===== Lịch sử áp dụng ===== */

    private toDate(value: string) {
        return new Date(`${value.slice(0, 10)}T00:00:00.000Z`)
    }

    private addDays(date: Date, days: number) {
        const next = new Date(date)
        next.setUTCDate(next.getUTCDate() + days)
        return next
    }

    private today() {
        return this.toDate(new Date().toISOString())
    }

    async listPeriods() {
        return this.prisma.vatRatePeriod.findMany({
            orderBy: { effectiveFrom: 'desc' },
            include: { vatRate: { select: { id: true, name: true, rate: true, isExempt: true, kind: true } } },
        })
    }

    /** Mức thuế GTGT áp dụng tại một ngày (mặc định hôm nay); null nếu chưa khai báo mốc phủ ngày đó. */
    async rateAt(date?: string) {
        const at = date ? this.toDate(date) : this.today()
        const period = await this.prisma.vatRatePeriod.findFirst({
            where: { effectiveFrom: { lte: at }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: at } }] },
            orderBy: { effectiveFrom: 'desc' },
            include: { vatRate: true },
        })
        return period ? { date: at, period: { id: period.id, effectiveFrom: period.effectiveFrom, effectiveTo: period.effectiveTo }, vatRate: period.vatRate } : null
    }

    async createPeriod(dto: CreateVatRatePeriodDto) {
        return this.savePeriod(dto)
    }

    async updatePeriod(id: string, dto: UpdateVatRatePeriodDto) {
        const current = await this.prisma.vatRatePeriod.findUnique({ where: { id } })
        if (!current) throw new NotFoundException('VAT_RATE_PERIOD_NOT_FOUND')
        return this.savePeriod(
            {
                vatRateId: dto.vatRateId ?? current.vatRateId,
                effectiveFrom: dto.effectiveFrom ?? current.effectiveFrom.toISOString(),
                effectiveTo: dto.effectiveTo !== undefined ? dto.effectiveTo : current.effectiveTo?.toISOString() ?? null,
                note: dto.note !== undefined ? dto.note : current.note,
            },
            id,
        )
    }

    async deletePeriod(id: string) {
        const found = await this.prisma.vatRatePeriod.findUnique({ where: { id }, select: { id: true } })
        if (!found) throw new NotFoundException('VAT_RATE_PERIOD_NOT_FOUND')
        await this.prisma.$transaction(async (tx) => {
            await tx.vatRatePeriod.delete({ where: { id } })
            await this.syncCurrentDefault(tx)
        })
        return { id }
    }

    /**
     * Lưu một mốc: mốc đang mở (chưa có ngày kết thúc) bắt đầu trước mốc mới thì tự đóng vào ngày hôm
     * trước; còn lại không cho chồng thời gian. Sau đó đồng bộ "VAT hiện tại" theo mốc phủ hôm nay.
     */
    private async savePeriod(dto: CreateVatRatePeriodDto, id?: string) {
        const vatRate = await this.prisma.vatRate.findUnique({ where: { id: dto.vatRateId }, select: { id: true } })
        if (!vatRate) throw new NotFoundException('VAT_RATE_NOT_FOUND')

        const from = this.toDate(dto.effectiveFrom)
        const to = dto.effectiveTo ? this.toDate(dto.effectiveTo) : null
        if (to && to < from) throw new BadRequestException('VAT_RATE_PERIOD_INVALID_RANGE')

        return this.prisma.$transaction(async (tx) => {
            const others = await tx.vatRatePeriod.findMany({ where: id ? { id: { not: id } } : {} })

            for (const other of others) {
                if (other.effectiveTo === null && other.effectiveFrom < from) {
                    await tx.vatRatePeriod.update({ where: { id: other.id }, data: { effectiveTo: this.addDays(from, -1) } })
                    other.effectiveTo = this.addDays(from, -1)
                }
            }

            const overlap = others.find((other) => {
                const otherTo = other.effectiveTo ?? new Date('9999-12-31T00:00:00.000Z')
                const thisTo = to ?? new Date('9999-12-31T00:00:00.000Z')
                return other.effectiveFrom <= thisTo && from <= otherTo
            })
            if (overlap) {
                throw new BadRequestException({
                    code: 'VAT_RATE_PERIOD_OVERLAP',
                    message: `Khoảng thời gian bị chồng với mốc từ ${overlap.effectiveFrom.toISOString().slice(0, 10)}${
                        overlap.effectiveTo ? ` đến ${overlap.effectiveTo.toISOString().slice(0, 10)}` : ''
                    }.`,
                })
            }

            const data = { vatRateId: dto.vatRateId, effectiveFrom: from, effectiveTo: to, note: dto.note?.trim() || null }
            const saved = id ? await tx.vatRatePeriod.update({ where: { id }, data }) : await tx.vatRatePeriod.create({ data })
            await this.syncCurrentDefault(tx)
            return saved
        })
    }

    /** "VAT hiện tại" = mức thuế của mốc phủ ngày hôm nay. Chưa có mốc nào phủ hôm nay thì giữ nguyên. */
    private async syncCurrentDefault(tx: Prisma.TransactionClient) {
        const today = this.today()
        const current = await tx.vatRatePeriod.findFirst({
            where: { effectiveFrom: { lte: today }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }] },
            orderBy: { effectiveFrom: 'desc' },
            select: { vatRateId: true },
        })
        if (!current) return
        await tx.vatRate.updateMany({ where: { id: { not: current.vatRateId } }, data: { isDefault: false } })
        await tx.vatRate.update({ where: { id: current.vatRateId }, data: { isDefault: true } })
    }

    private normalize(dto: CreateVatRateDto) {
        const name = dto.name?.trim()
        if (!name) throw new BadRequestException('VAT_RATE_NAME_REQUIRED')

        // Loại 0đ (KCT, KKKNT, KTPVDC, KTGTT) luôn thuế suất 0; cờ isExempt đi theo loại.
        const kind = dto.kind ?? (dto.isExempt === true ? VatRateKind.KCT : VatRateKind.RATE)
        const isExempt = kind !== VatRateKind.RATE
        const rate = isExempt ? 0 : Number(dto.rate)
        if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
            throw new BadRequestException('INVALID_VAT_RATE')
        }

        return {
            name,
            kind,
            rate: new Prisma.Decimal(rate),
            isExempt,
            isActive: dto.isActive ?? true,
            isDefault: dto.isDefault ?? false,
            sortOrder: dto.sortOrder ?? 0,
        }
    }

    private isUniqueError(error: unknown) {
        return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
    }
}
