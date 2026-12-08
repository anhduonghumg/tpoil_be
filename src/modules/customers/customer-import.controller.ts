import { AuditAction, AuditEntity } from 'src/audit/audit.decorator'
import { BadRequestException, Body, Controller, Get, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import { Type } from 'class-transformer'
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator'
import type { Response } from 'express'
import { memoryStorage } from 'multer'
import { AuditInterceptor } from 'src/audit/audit.interceptor'
import { ModuleName } from 'src/common/decorators/module-name.decorator'
import { MODULE_CODES } from 'src/common/constants/modules'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { success } from 'src/common/http/http.response.util'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { CustomerImportLayout, CustomerImportService } from './customer-import.service'

class ImportKindDto {
    @IsIn(['CUSTOMER', 'SUPPLIER'])
    kind!: 'CUSTOMER' | 'SUPPLIER'
}

class ImportSheetDto {
    @IsOptional() @IsString() @MaxLength(100)
    sheet?: string

    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(20)
    headerRow?: number
}

class ImportLayoutDto extends ImportSheetDto {
    @IsIn(['CUSTOMER', 'SUPPLIER'])
    kind!: 'CUSTOMER' | 'SUPPLIER'

    /** JSON object { field: zero-based column index | null } chosen in the column matching step. */
    @IsOptional() @IsString() @MaxLength(4000)
    mapping?: string
}

function layout(body: ImportLayoutDto): CustomerImportLayout {
    let mapping: CustomerImportLayout['mapping']
    if (body.mapping) {
        try { mapping = JSON.parse(body.mapping) } catch { /* handled below */ }
        if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping) || Object.values(mapping).some(value => value !== null && typeof value !== 'number')) {
            throw new BadRequestException('Cách ghép cột không hợp lệ. Vui lòng chọn lại cột.')
        }
    }
    return { sheet: body.sheet || undefined, headerRow: body.headerRow, mapping }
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

    @Post('inspect')
    @AuditAction('SKIP')
    @UseInterceptors(upload)
    async inspect(@UploadedFile() file: Express.Multer.File, @Body() body: ImportSheetDto) {
        return success(this.service.inspect(this.buffer(file), { sheet: body.sheet || undefined, headerRow: body.headerRow }))
    }

    @Post('preview')
    @AuditAction('SKIP')
    @UseInterceptors(upload)
    async preview(@UploadedFile() file: Express.Multer.File, @Body() body: ImportLayoutDto) {
        return success(await this.service.preview(this.buffer(file), body.kind, layout(body)))
    }

    @Post()
    @AuditAction('IMPORT')
    @UseInterceptors(upload)
    async import(@UploadedFile() file: Express.Multer.File, @Body() body: ImportLayoutDto) {
        return success(await this.service.import(this.buffer(file), body.kind, layout(body)), 'Đã nhập toàn bộ file.')
    }
}
