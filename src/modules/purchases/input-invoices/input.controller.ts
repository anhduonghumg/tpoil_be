import { suggestions } from './input-matching'
import {
    ForbiddenException,
    BadRequestException,
    Body,
    Controller,
    Get,
    Inject,
    Param,
    ParseUUIDPipe,
    Post,
    Query,
    Req,
    UseGuards,
} from '@nestjs/common'
import { IsBoolean, IsString, IsUUID, IsOptional, Length, IsIn, Matches, IsInt, Max, Min } from 'class-validator'
import { Type } from 'class-transformer'
import { randomUUID } from 'crypto'
import type Redis from 'ioredis'
import { InvoiceEnvironment, Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { QUEUE_CONN } from 'src/infra/queue/queue.tokens'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { InputSync } from './input-sync'
import { MisaInput, checkDates, isoDay, type Row } from './misa-input'
import { RedisSerialExecutor } from 'src/infra/queue/redis-serial-executor'

const admin = PERMISSIONS.system.rbacAdmin
const sync = PERMISSIONS.purchases.inputSync
type Caller = { session: { auth: { userId: string; permissions: string[] } } }
class Login {
    @IsIn(['TEST', 'PRODUCTION']) environment: InvoiceEnvironment
    @IsOptional() @IsString() @Matches(/^\d{10}(-?\d{3})?$/) taxCode?: string
    @IsUUID() entityId: string
    @IsString() @Matches(/^[a-zA-Z0-9_-]{1,128}$/) clientId: string
    @IsString() @Length(1, 160) username: string
    @IsString() @Length(1, 512) password: string
}
class Connect {
    @IsUUID() ticket: string
    @IsString() @Length(1, 128) org: string
    @IsString() from: string
}
class Activate {
    @IsIn(['TEST', 'PRODUCTION']) environment: InvoiceEnvironment
    @IsOptional() @IsBoolean() automatic?: boolean
}
class Toggle {
    @IsBoolean() automatic: boolean
}
class Period {
    @IsOptional() @IsString() from?: string
    @IsOptional() @IsString() to?: string
}
class Filters extends Period {
    @IsUUID() connectionId: string
    @IsOptional() @IsString() @Length(0, 120) q?: string
    @IsOptional() @IsString() @Length(0, 120) seller?: string
    @IsOptional() @IsIn(['ATTENTION', 'CHANGE', 'RISK', 'DELETED', 'BUYER', 'OTHER', 'NO_XML']) status?: string
    @Type(() => Number) @IsInt() @Min(1) @Max(1000000) page = 1
    @Type(() => Number) @IsInt() @Min(1) @Max(100) size = 25
}
@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions(PERMISSIONS.purchases.inputView, sync)
@Controller('input-invoices')
export class InputController {
    constructor(
        private db: PrismaService,
        private misa: MisaInput,
        private jobs: InputSync,
        @Inject(QUEUE_CONN) private redis: Redis,
        private serial: RedisSerialExecutor,
    ) {}
    @Get('connections')
    async connections(@Req() req: Caller) {
        const manage = req.session.auth.permissions.includes(admin)
        const connections = await this.db.inputInvoiceConnection.findMany({
            where: manage ? {} : { active: true },
            select: {
                id: true,
                name: true,
                environment: true,
                active: true,
                legalEntityId: true,
                taxCode: true,
                automatic: true,
                lastSync: true,
                fromDate: true,
                runs: { take: 6, orderBy: { createdAt: 'desc' }, omit: { actor: true } },
            },
            orderBy: { name: 'asc' },
        })
        const entities = manage
            ? await this.db.legalEntity.findMany({ select: { id: true, code: true, party: { select: { name: true, taxCode: true } } } })
            : []
        return { connections, entities }
    }
    @Post('discover')
    @RequirePermissions(admin)
    async discover(@Req() req: Caller, @Body() dto: Login) {
        const entity = await this.db.legalEntity.findUniqueOrThrow({ where: { id: dto.entityId }, include: { party: true } })
        const taxCode = dto.environment === 'TEST' ? dto.taxCode : entity.party.taxCode?.trim() || dto.taxCode
        if (!taxCode || !/^\d{10}(-?\d{3})?$/.test(taxCode)) throw new BadRequestException('Pháp nhân chưa có MST hợp lệ.')
        const info = await this.misa.discover(dto.clientId, taxCode, dto.username.trim(), dto.password)
        const ticket = randomUUID()
        await this.redis.set(
            'input-ticket:' + req.session.auth.userId + ':' + ticket,
            JSON.stringify({ ...info, environment: dto.environment, legalEntityId: entity.id }),
            'EX',
            600,
        )
        return { ticket, orgs: info.orgs }
    }
    @Post('connect')
    @RequirePermissions(admin)
    async connect(@Req() req: Caller, @Body() dto: Connect) {
        checkDates(dto.from, isoDay())
        const key = 'input-ticket:' + req.session.auth.userId + ':' + dto.ticket
        const value = await this.redis.get(key)
        if (!value) throw new BadRequestException('Phiên cấu hình hết hạn. Hãy kết nối lại.')
        const { orgs, ...credentials } = JSON.parse(value) as Awaited<ReturnType<MisaInput['discover']>> & {
            legalEntityId: string
            environment: InvoiceEnvironment
        }
        if (!['TEST', 'PRODUCTION'].includes(credentials.environment)) throw new BadRequestException('Xác thực lại để chọn môi trường.')
        const name = orgs.find((x) => x.id === dto.org)?.name
        if (!name) throw new BadRequestException('Tổ chức không nằm trong danh sách đã xác thực.')
        const data = { ...credentials, org: dto.org, name, fromDate: dto.from, automatic: false, lastSync: null }
        const existing = await this.db.inputInvoiceConnection.findUnique({
            where: { environment_subscriber_org: { environment: data.environment, subscriber: data.subscriber, org: data.org } },
        })
        if (existing && existing.legalEntityId !== data.legalEntityId)
            throw new BadRequestException('Tổ chức đã liên kết với pháp nhân khác.')
        const save = async () => {
            if (
                existing &&
                (await this.db.inputInvoiceRun.count({ where: { connectionId: existing.id, state: { in: ['QUEUED', 'RUNNING'] } } }))
            )
                throw new BadRequestException('Đợi đồng bộ kết thúc trước khi kết nối lại.')
            const select = { id: true }
            const c = existing
                ? await this.db.inputInvoiceConnection.update({
                      where: { id: existing.id, legalEntityId: data.legalEntityId },
                      data,
                      select,
                  })
                : await this.db.inputInvoiceConnection.create({ data, select })
            await this.redis.del(key)
            return c
        }
        return existing ? this.serial.run('input-run:' + existing.id, 0, save) : save()
    }
    @Post(':id/activate')
    @RequirePermissions(admin)
    activate(@Param('id', ParseUUIDPipe) id: string, @Body() dto: Activate) {
        if (dto.automatic && dto.environment !== 'PRODUCTION') throw new BadRequestException('Thử nghiệm chỉ đồng bộ thủ công.')
        return this.db.$transaction(async (tx) => {
            const c = await tx.inputInvoiceConnection.findUniqueOrThrow({
                where: { id },
                select: { environment: true, legalEntityId: true },
            })
            if (c.environment !== dto.environment) throw new BadRequestException('Môi trường đã thay đổi. Tải lại cấu hình.')
            const legalEntityId = c.legalEntityId
            await tx.$queryRaw`SELECT "id" FROM "LegalEntity" WHERE "id"=${legalEntityId}::uuid FOR UPDATE`
            if (await tx.inputInvoiceRun.count({ where: { connection: { legalEntityId }, state: { in: ['RUNNING', 'QUEUED'] } } }))
                throw new BadRequestException('Đợi đồng bộ kết thúc trước khi chuyển môi trường.')
            await tx.inputInvoiceConnection.updateMany({
                where: { legalEntityId, environment: { not: c.environment } },
                data: { active: false, automatic: false },
            })
            await tx.inputInvoiceConnection.updateMany({ where: { legalEntityId, environment: c.environment }, data: { active: true } })
            if (typeof dto.automatic === 'boolean') {
                await tx.inputInvoiceConnection.update({ where: { id }, data: { automatic: dto.automatic } })
            }
            return { id, environment: c.environment }
        })
    }
    @Post(':id/automatic')
    @RequirePermissions(admin)
    automatic(@Param('id', ParseUUIDPipe) id: string, @Body() dto: Toggle) {
        return this.db.inputInvoiceConnection.update({
            where: { id, active: true, environment: 'PRODUCTION' },
            data: { automatic: dto.automatic },
            select: { id: true, automatic: true },
        })
    }
    @Post(':id/sync')
    @RequirePermissions(sync)
    enqueue(@Req() req: Caller, @Param('id', ParseUUIDPipe) id: string, @Body() body: Period) {
        if (!!body.from !== !!body.to) throw new BadRequestException('Cần chọn đủ hai ngày.')
        return this.jobs.enqueue(id, req.session.auth.userId, body.from && body.to ? { from: body.from, to: body.to } : undefined)
    }
    @Get()
    async list(@Query() f: Filters) {
        if (f.from || f.to) checkDates(f.from ?? '', f.to ?? '')
        const contains = (value?: string) => (value?.trim() ? { contains: value.trim(), mode: 'insensitive' as const } : undefined)
        const base: Prisma.InputInvoiceWhereInput = {
            connectionId: f.connectionId,
            search: contains(f.q),
            seller: contains(f.seller),
            issued: f.from && f.to ? { gte: new Date(f.from), lte: new Date(f.to) } : undefined,
        }
        const where = {
            ...base,
            ...(f.status === 'NO_XML' ? { hasXml: false } : f.status === 'ATTENTION' ? { status: { not: 'OTHER' } } : { status: f.status }),
        }
        const [items, total, attention, missing, all] = await this.db.$transaction([
            this.db.inputInvoice.findMany({
                where,
                omit: { payload: true, search: true },
                include: { draft: { select: { supplierInvoice: { select: { status: true } } } } },
                orderBy: [{ issued: 'desc' }, { id: 'asc' }],
                skip: (f.page - 1) * f.size,
                take: f.size,
            }),
            this.db.inputInvoice.count({ where }),
            this.db.inputInvoice.count({ where: { ...base, status: { not: 'OTHER' } } }),
            this.db.inputInvoice.count({ where: { ...base, hasXml: false } }),
            this.db.inputInvoice.count({ where: base }),
        ])
        return { items, total, attention, missing, all }
    }
    @Get(':id/suggestions')
    suggestions(@Req() req: Caller, @Param('id', ParseUUIDPipe) id: string) {
        const roles = req.session.auth.permissions
        if (!roles.includes(admin) && !roles.includes(PERMISSIONS.purchases.view)) throw new ForbiddenException('Cần quyền xem đơn mua.')
        return suggestions(this.db, id)
    }
    @Get(':id')
    async detail(@Param('id', ParseUUIDPipe) id: string) {
        const { payload, ...invoice } = await this.db.inputInvoice.findUniqueOrThrow({
            where: { id },
            omit: { search: true },
            include: { draft: { select: { supplierInvoice: { select: { status: true } } } } },
        })
        const row = payload as Row
        const fields = (a: unknown, keys: string[]) =>
            Array.isArray(a) ? a.map((r) => Object.fromEntries(keys.map((k) => [k, r?.[k]]))) : []
        return {
            ...invoice,
            reason: row.InfoChangeInvoice,
            sourceStatus: row.StatusInvoice,
            signature: row.SignatureStatus,
            risk: row.SellerRiskStatus,
            accountingDate: row.AccountingDate,
            items: fields(row.Items, [
                'ItemName',
                'Quantity',
                'UnitName',
                'UnitPrice',
                'DiscountAmount',
                'VatRate',
                'VatAmount',
                'Amount',
                'AmountWithoutVat',
            ]),
            vatRates: fields(row.ListVat, ['VatRate', 'TotalVATAmount', 'TotalAmountWithoutVat']),
            related: fields(row.InvoiceRelateds ?? row.InvConnect?.InvoiceRelateds, ['Series', 'InvoiceNo', 'InvoiceDate', 'Status']),
        }
    }
}
