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
import { CustomerImportLayout, CustomerImportService, VALUE_FIELDS } from './customer-import.service'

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

    /** JSON { số dòng Excel: { trường: mã trong hệ thống } } chọn lại trên bảng xem trước. */
    @IsOptional() @IsString() @MaxLength(500_000)
    rowValues?: string

    /** JSON [số dòng Excel] đã lưu ở lần nhập trước: bỏ qua khi đọc lại file. */
    @IsOptional() @IsString() @MaxLength(10_000)
    skipRows?: string

    /** JSON [số dòng Excel] trùng hồ sơ có sẵn mà người dùng chọn cập nhật hồ sơ cũ. */
    @IsOptional() @IsString() @MaxLength(10_000)
    updateRows?: string

    /** 'true' = chỉ lưu các dòng hợp lệ. */
    @IsOptional() @IsIn(['true', 'false'])
    onlyValid?: string
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function layout(body: ImportLayoutDto): CustomerImportLayout {
    let mapping: CustomerImportLayout['mapping']
    if (body.mapping) {
        try { mapping = JSON.parse(body.mapping) } catch { /* handled below */ }
        if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping) || Object.values(mapping).some(value => value !== null && typeof value !== 'number')) {
            throw new BadRequestException('Cách ghép cột không hợp lệ. Vui lòng chọn lại cột.')
        }
    }
    let rowValues: CustomerImportLayout['rowValues']
    if (body.rowValues) {
        let parsed: unknown
        try { parsed = JSON.parse(body.rowValues) } catch { /* handled below */ }
        const valid = isPlainObject(parsed) && Object.entries(parsed).every(([rowNumber, values]) =>
            /^\d{1,6}$/.test(rowNumber) && isPlainObject(values)
            && Object.entries(values).every(([field, value]) => (VALUE_FIELDS as readonly string[]).includes(field) && typeof value === 'string' && value.length <= 1000))
        if (!valid) throw new BadRequestException('Dữ liệu chọn lại trên bảng không hợp lệ. Vui lòng chọn lại.')
        rowValues = parsed as CustomerImportLayout['rowValues']
    }
    const rowList = (text: string | undefined, message: string) => {
        if (!text) return undefined
        let parsed: unknown
        try { parsed = JSON.parse(text) } catch { /* handled below */ }
        if (!Array.isArray(parsed) || parsed.some(value => !Number.isInteger(value) || value < 1 || value > 1_000_000)) throw new BadRequestException(message)
        return parsed as number[]
    }
    const skipRows = rowList(body.skipRows, 'Danh sách dòng đã lưu không hợp lệ. Vui lòng chọn lại file.')
    const updateRows = rowList(body.updateRows, 'Danh sách dòng cập nhật không hợp lệ. Vui lòng chọn lại.')
    return { sheet: body.sheet || undefined, headerRow: body.headerRow, mapping, rowValues, skipRows, updateRows, onlyValid: body.onlyValid === 'true' || undefined }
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
        return success(await this.service.import(this.buffer(file), body.kind, layout(body)), body.onlyValid === 'true' ? 'Đã lưu các dòng hợp lệ.' : 'Đã nhập toàn bộ file.')
    }
}
