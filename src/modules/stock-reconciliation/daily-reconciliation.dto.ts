import { Type, plainToInstance } from 'class-transformer'
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, validateSync } from 'class-validator'
import { BadRequestException } from '@nestjs/common'
import { TEMPLATE_MODE } from './daily-reconciliation.logic'

export class DailyImportDto {
    @IsUUID() warehouseId!: string
    @IsUUID() supplierId!: string
    /** Derived from the template; any value sent by the client is overwritten. */
    @IsOptional() @IsIn(['TP', 'NCC']) mode!: 'TP' | 'NCC'
    @IsIn(['TP', 'HGK']) template!: 'TP' | 'HGK'
    @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(100, { each: true }) sheets!: string[]
    /** Supplier depot code read from the file (HGK "Kho"); remembered to preselect our warehouse next time. */
    @IsOptional() @IsString() @MaxLength(50) sourceWarehouse?: string
    @Matches(/^\d{4}-\d{2}-\d{2}$/) dateFrom!: string
    @Matches(/^\d{4}-\d{2}-\d{2}$/) dateTo!: string
    @IsIn(['ACTUAL', 'V15']) basis!: 'ACTUAL' | 'V15'
    @IsObject() productMapping!: Record<string, string>
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) version?: number
}
export class DailySessionQueryDto {
    @IsOptional() @IsUUID() warehouseId?: string
    @IsOptional() @IsUUID() supplierId?: string
    @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dateFrom?: string
    @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dateTo?: string
}
export class DailySessionSearchDto {
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize = 20
    @IsOptional() @IsString() @MaxLength(100) keyword?: string
    @IsOptional() @IsString() @MaxLength(100) warehouse?: string
    @IsOptional() @IsString() @MaxLength(100) supplier?: string
    @IsOptional() @IsIn(['TP', 'NCC']) mode?: 'TP' | 'NCC'
    @IsOptional() @IsIn(['ALL', 'TODO', 'READY', 'CLOSED']) tab?: 'ALL' | 'TODO' | 'READY' | 'CLOSED'
    @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string
    @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string
}
export class DailyVersionDto {
    @Type(() => Number) @IsInt() @Min(1) version!: number
}
export class DailyDecisionDto extends DailyVersionDto {
    @IsString() @MaxLength(250) key!: string
    @IsOptional() @IsString() @MaxLength(250) internalKey?: string
    @IsString() @MaxLength(2000) note!: string
    @IsOptional() @IsBoolean() accepted?: boolean
}
export function parseImportDto(raw: string): DailyImportDto {
    let value: unknown
    try { value = JSON.parse(raw) } catch { throw new BadRequestException('Thiếu thông tin nhập file.') }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('Thông tin nhập không hợp lệ.')
    const dto = plainToInstance(DailyImportDto, value)
    if (validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).length) throw new BadRequestException('Kiểm tra NCC, kho, ngày và file.')
    dto.mode = TEMPLATE_MODE[dto.template]
    const entries = Object.entries(dto.productMapping)
    if (entries.length > 40 || entries.some(([k, v]) => !k || typeof v !== 'string' || !/^[0-9a-f-]{36}$/i.test(v))) {
        throw new BadRequestException('Ánh xạ mặt hàng không hợp lệ.')
    }
    return dto
}
