import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common'
import type { Request } from 'express'
import { success } from 'src/common/http/http.response.util'
import { AuditEntity } from 'src/audit/audit.decorator'
import { AuditInterceptor } from 'src/audit/audit.interceptor'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { CreateMerchantTypeDto, UpdateMerchantTypeDto } from './dto/merchant-type.dto'
import { MerchantTypesService } from './merchant-types.service'

const getReqId = (req: Request) => (req.headers['x-request-id'] as string) || (req as any).requestId

/** Danh mục loại thương nhân xăng dầu (TNPP, TNDM, TNDL, MBTTBB...). */
@UseGuards(LoggedInGuard)
@UseInterceptors(AuditInterceptor)
@AuditEntity('MERCHANT_TYPE')
@Controller('merchant-types')
export class MerchantTypesController {
    constructor(private readonly service: MerchantTypesService) {}

    @Get()
    async list(@Req() req: Request) {
        return success(await this.service.list(), 'OK', 200, getReqId(req))
    }

    @Post()
    async create(@Body() dto: CreateMerchantTypeDto, @Req() req: Request) {
        return success(await this.service.create(dto), 'Đã thêm loại thương nhân', 201, getReqId(req))
    }

    @Patch(':id')
    async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateMerchantTypeDto, @Req() req: Request) {
        return success(await this.service.update(id, dto), 'Đã cập nhật loại thương nhân', 200, getReqId(req))
    }

    @Delete(':id')
    async remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
        return success(await this.service.remove(id), 'Đã xóa loại thương nhân', 200, getReqId(req))
    }
}
