import { BadRequestException, Body, Controller, Get, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import { IsIn } from 'class-validator'
import type { Response } from 'express'
import { memoryStorage } from 'multer'
import { AuditInterceptor } from 'src/audit/audit.interceptor'
import { ModuleName } from 'src/common/decorators/module-name.decorator'
import { MODULE_CODES } from 'src/common/constants/modules'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { success } from 'src/common/http/http.response.util'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { CustomerImportService } from './customer-import.service'

class ImportKindDto {
    @IsIn(['CUSTOMER', 'SUPPLIER'])
    kind!: 'CUSTOMER' | 'SUPPLIER'
}

const upload = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } })

@Controller('customers/import')
@UseGuards(LoggedInGuard, PermissionsGuard)
@RequirePermissions('customers.create')
@ModuleName(MODULE_CODES.CUSTOMER)
@UseInterceptors(AuditInterceptor)
export class CustomerImportController {
    constructor(private readonly service: CustomerImportService) {}

    private buffer(file?: Express.Multer.File) {
        if (!file?.buffer || !/\.(xlsx|xls)$/i.test(file.originalname)) throw new BadRequestException('Vui lòng chọn file Excel .xlsx hoặc .xls (tối đa 5 MB).')
        return file.buffer
    }

    @Get('template')
    async template(@Query() query: ImportKindDto, @Res() res: Response) {
        const buffer = await this.service.template(query.kind)
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename="${query.kind === 'CUSTOMER' ? 'khach-hang' : 'nha-cung-cap'}-mau.xlsx"`)
        res.end(buffer)
    }

    @Post('preview')
    @UseInterceptors(upload)
    async preview(@UploadedFile() file: Express.Multer.File, @Body() body: ImportKindDto) {
        return success(await this.service.preview(this.buffer(file), body.kind))
    }

    @Post()
    @UseInterceptors(upload)
    async import(@UploadedFile() file: Express.Multer.File, @Body() body: ImportKindDto) {
        return success(await this.service.import(this.buffer(file), body.kind), 'Đã nhập toàn bộ file.')
    }
}
