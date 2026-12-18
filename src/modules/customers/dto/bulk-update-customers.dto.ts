import { Type } from 'class-transformer'
import {
    ArrayMaxSize,
    ArrayMinSize,
    ArrayUnique,
    IsArray,
    IsDateString,
    IsIn,
    IsOptional,
    IsString,
    IsUUID,
    MaxLength,
    ValidateNested,
} from 'class-validator'
import { PartyRoleType } from '@prisma/client'
import { OwnerEffectiveDatesDto } from './create-customer.dto'

/** Vai trò dịch vụ được thêm/bỏ hàng loạt. Khách hàng / Nhà cung cấp / Nội bộ không sửa hàng loạt ở đây. */
export const BULK_SERVICE_ROLES = [
    PartyRoleType.SHIP_OWNER,
    PartyRoleType.SEA_CARRIER,
    PartyRoleType.ROAD_CARRIER,
    PartyRoleType.INSURER,
    PartyRoleType.SURVEYOR,
    PartyRoleType.SHIPPING_AGENT,
    PartyRoleType.STORAGE_LESSOR,
    PartyRoleType.OTHER,
] as const

/**
 * Sửa nhiều đối tác cùng lúc: chỉ trường nào được gửi lên mới bị đổi (undefined = giữ nguyên).
 * null ở merchantRole / documentOwnerEmpId / managerOwnerEmpId = bỏ trống.
 */
export class BulkUpdateCustomersDto {
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(500)
    @ArrayUnique()
    @IsUUID('all', { each: true })
    ids!: string[]

    // ---- Phân loại thương nhân ----
    @IsOptional()
    @IsString()
    @MaxLength(20)
    merchantRole?: string | null

    @IsOptional()
    @IsDateString()
    merchantEffectiveFrom?: string

    @IsOptional()
    @IsArray()
    @IsIn([...BULK_SERVICE_ROLES], { each: true })
    addPartnerRoles?: PartyRoleType[]

    @IsOptional()
    @IsArray()
    @IsIn([...BULK_SERVICE_ROLES], { each: true })
    removePartnerRoles?: PartyRoleType[]

    // ---- Phụ trách & Quản lý ----
    @IsOptional()
    @IsUUID('all')
    salesOwnerEmpId?: string

    @IsOptional()
    @IsUUID('all')
    accountingOwnerEmpId?: string

    @IsOptional()
    @IsUUID('all')
    legalOwnerEmpId?: string

    @IsOptional()
    @IsUUID('all')
    documentOwnerEmpId?: string | null

    @IsOptional()
    @IsUUID('all')
    managerOwnerEmpId?: string | null

    @IsOptional()
    @ValidateNested()
    @Type(() => OwnerEffectiveDatesDto)
    ownerEffectiveDates?: OwnerEffectiveDatesDto
}
