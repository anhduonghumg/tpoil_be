import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import type { Request } from 'express'
import { Type } from 'class-transformer'
import {
    ArrayMinSize,
    IsArray,
    IsBoolean,
    IsDateString,
    IsEnum,
    IsIn,
    IsNumber,
    IsOptional,
    IsString,
    IsUUID,
    MaxLength,
    Min,
    ValidateIf,
    ValidateNested,
} from 'class-validator'
import { SalesQuotaPeriod } from '@prisma/client'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { SalesQuotaService } from './sales-quota.service'
import type { SalesActor } from './sales-order-workflow.service'

function actorFrom(req: Request): SalesActor {
    const auth = (req.session as any)?.auth
    return { userId: auth?.userId ?? (req as any).user?.id ?? null, permissions: auth?.permissions ?? [] }
}

export class ListSalesQuotasQueryDto {
    /** Bỏ trống = đang áp dụng và sắp áp dụng; ENDED = đã kết thúc; ALL = tất cả. */
    @IsOptional()
    @IsIn(['ENDED', 'ALL'])
    state?: string

    @IsOptional()
    @IsUUID()
    productId?: string
}

export class CreateSalesQuotaDto {
    @IsUUID()
    productId: string

    @IsEnum(SalesQuotaPeriod)
    period: SalesQuotaPeriod

    @Type(() => Number)
    @IsNumber()
    @Min(0)
    quotaQty: number

    /** Bỏ trống = áp dụng ngay. */
    @IsOptional()
    @IsDateString()
    startsAt?: string

    /** Bỏ trống = tới khi bấm kết thúc. */
    @IsOptional()
    @ValidateIf((_, value) => value !== null)
    @IsDateString()
    endsAt?: string | null

    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string
}

export class UpdateSalesQuotaDto {
    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @Min(0)
    quotaQty?: number

    @IsOptional()
    @ValidateIf((_, value) => value !== null)
    @IsDateString()
    endsAt?: string | null

    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string | null
}

export class BulkQuotaItemDto {
    @IsUUID()
    productId: string

    /** null = bỏ giới hạn mặt hàng này. */
    @ValidateIf((_, value) => value !== null)
    @Type(() => Number)
    @IsNumber()
    @Min(0)
    quotaQty: number | null
}

export class BulkApplySalesQuotasDto {
    @IsEnum(SalesQuotaPeriod)
    period: SalesQuotaPeriod

    @IsOptional()
    @IsDateString()
    startsAt?: string

    @IsOptional()
    @ValidateIf((_, value) => value !== null)
    @IsDateString()
    endsAt?: string | null

    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string

    @IsArray()
    @ArrayMinSize(1)
    @ValidateNested({ each: true })
    @Type(() => BulkQuotaItemDto)
    items: BulkQuotaItemDto[]
}

export class RequestQuotaOverrideDto {
    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string
}

export class DecideQuotaOverrideDto {
    @IsBoolean()
    approve: boolean

    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string
}

/** Hạn mức bán lúc khan hàng (theo mặt hàng; cả đợt hoặc mỗi ngày). */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-quotas')
export class SalesQuotaController {
    constructor(private readonly service: SalesQuotaService) {}

    @Get()
    @RequirePermissions(PERMISSIONS.sales.view)
    list(@Query() query: ListSalesQuotasQueryDto) {
        return this.service.list(query)
    }

    /** Hạn mức đang áp dụng — màn nhập đơn dùng để hiện "còn được bán theo hạn mức". */
    @Get('active')
    @RequirePermissions(PERMISSIONS.sales.view)
    active() {
        return this.service.activeUsage()
    }

    /** Bảng đặt hạn mức: mọi mặt hàng + tồn được bán + hạn mức hiện có. */
    @Get('setup')
    @RequirePermissions(PERMISSIONS.sales.quotaManage)
    setup() {
        return this.service.setup()
    }

    /** Đặt hạn mức cho nhiều mặt hàng một lần. */
    @Post('bulk')
    @RequirePermissions(PERMISSIONS.sales.quotaManage)
    bulkApply(@Body() dto: BulkApplySalesQuotasDto, @Req() req: Request) {
        return this.service.bulkApply(dto, actorFrom(req))
    }

    @Post()
    @RequirePermissions(PERMISSIONS.sales.quotaManage)
    create(@Body() dto: CreateSalesQuotaDto, @Req() req: Request) {
        return this.service.create(dto, actorFrom(req))
    }

    @Patch(':id')
    @RequirePermissions(PERMISSIONS.sales.quotaManage)
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateSalesQuotaDto) {
        return this.service.update(id, dto)
    }

    @Post(':id/close')
    @RequirePermissions(PERMISSIONS.sales.quotaManage)
    close(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return this.service.close(id, actorFrom(req))
    }

    /** Sale xin vượt hạn mức cho đơn — gửi quản lý Sale. */
    @Post('orders/:orderId/override-request')
    @RequirePermissions(PERMISSIONS.sales.view)
    requestOverride(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: RequestQuotaOverrideDto, @Req() req: Request) {
        return this.service.requestOverride(orderId, dto.note, actorFrom(req))
    }

    /** Quản lý Sale cho phép / không cho phép vượt hạn mức. */
    @Post('orders/:orderId/override-decision')
    @RequirePermissions(PERMISSIONS.sales.oversell)
    decideOverride(@Param('orderId', ParseUUIDPipe) orderId: string, @Body() dto: DecideQuotaOverrideDto, @Req() req: Request) {
        return this.service.decideOverride(orderId, dto.approve, dto.note, actorFrom(req))
    }
}
