import { Transform, Type } from 'class-transformer'
import {
    IsArray,
    IsBoolean,
    IsDate,
    IsDateString,
    IsEnum,
    IsIn,
    IsOptional,
    IsString,
    IsNotEmpty,
    MaxLength,
    ValidateNested,
} from 'class-validator'
import { CustomerRole, CustomerStatus, PartyRoleType, PartyType, TaxSource } from '@prisma/client'
import { PartyBankAccountInputDto } from './party-bank-account.dto'
import { IsEmailList, normalizeEmailList } from 'src/common/utils/email-list'

/** Ngày áp dụng người phụ trách mới, từng vai trò (YYYY-MM-DD). */
export class OwnerEffectiveDatesDto {
    @IsOptional() @IsDateString() SALES?: string
    @IsOptional() @IsDateString() ACCOUNTING?: string
    @IsOptional() @IsDateString() DOCUMENT?: string
    @IsOptional() @IsDateString() LEGAL?: string
    @IsOptional() @IsDateString() MANAGER?: string
}

export class CreateCustomerDto {
    @IsOptional()
    @IsString()
    @MaxLength(50)
    code?: string

    @IsString()
    @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
    @IsNotEmpty({ message: 'Tên đối tác là bắt buộc' })
    @MaxLength(255)
    name!: string

    @Transform(({ value }) => typeof value === 'string' ? value.replace(/[\s-]/g, '').toUpperCase() : value)
    @IsNotEmpty({ message: 'Mã số thuế là bắt buộc' })
    @IsString()
    @MaxLength(50)
    taxCode!: string

    @IsOptional()
    @IsBoolean()
    taxVerified?: boolean

    @IsOptional()
    @IsEnum(TaxSource)
    taxSource?: TaxSource

    @IsOptional()
    @Type(() => Date)
    @IsDate()
    taxSyncedAt?: Date

    /**
     * @deprecated Bộ vai trò Đại lý/Bán lẻ/Bán buôn đã bị loại thương nhân xăng dầu thay thế.
     * Vẫn nhận để client cũ không vỡ, nhưng không còn được ghi xuống DB.
     */
    @Transform(({ value }) => (value == null || Array.isArray(value) ? value : [value]))
    @IsOptional()
    @IsArray()
    @IsEnum(CustomerRole, { each: true })
    roles?: CustomerRole[]

    @IsOptional()
    @IsArray()
    /**
     * Legacy clients used this field for the complete partner-role picker and
     * therefore may send CUSTOMER/SUPPLIER or a merchant role (TNPP/TNDM/TNDL)
     * alongside the operational roles. The service normalizes these values and
     * derives CUSTOMER/SUPPLIER from merchantRole when applicable.
     */
    @IsEnum(PartyRoleType, { each: true })
    partnerRoles?: PartyRoleType[]

    @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
    @IsNotEmpty({ message: 'Địa chỉ xuất hóa đơn là bắt buộc' })
    @IsString()
    billingAddress!: string

    @IsOptional()
    @IsString()
    shippingAddress?: string

    /** Một hoặc nhiều email, ngăn bằng dấu chấm phẩy. */
    @IsOptional()
    @Transform(({ value }) => (typeof value === 'string' ? normalizeEmailList(value) || undefined : value))
    @MaxLength(500)
    @IsEmailList()
    contactEmail?: string

    @IsOptional()
    @IsString()
    contactPhone?: string

    /**
     * Danh sách tài khoản ngân hàng của đối tác. Thay cho ô số tài khoản đơn lẻ cũ:
     * đề nghị thanh toán chọn tài khoản thụ hưởng từ đây.
     */
    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => PartyBankAccountInputDto)
    bankAccounts?: PartyBankAccountInputDto[]

    @IsOptional()
    @IsEnum(CustomerStatus)
    status?: CustomerStatus

    @IsOptional()
    @IsString()
    note?: string

    @IsOptional()
    @IsString()
    salesOwnerEmpId?: string

    @IsOptional()
    @IsString()
    accountingOwnerEmpId?: string

    @IsOptional()
    @IsString()
    legalOwnerEmpId?: string

    @IsOptional()
    @IsEnum(PartyType)
    partyType?: PartyType

    /**
     * Mã loại thương nhân xăng dầu trong danh mục (VD TNPP). Khi có, hệ thống tự sinh CUSTOMER/SUPPLIER
     * tương ứng nên không cần tick tay isCustomer/isSupplier nữa. Mã được kiểm với danh mục khi lưu.
     */
    @IsOptional()
    @IsString()
    @MaxLength(20)
    merchantRole?: string | null

    /**
     * Ngày loại thương nhân bắt đầu có hiệu lực. Phân loại đổi theo từng năm và chứng từ
     * cũ phải đọc theo loại tại thời điểm của nó, nên kỳ mới cần ngày riêng chứ không
     * mặc định là hôm nay. Bỏ trống = áp dụng từ hôm nay.
     */
    @IsOptional()
    @IsDateString()
    merchantEffectiveFrom?: string

    /** Ngày người phụ trách mới bắt đầu phụ trách (đổi người phụ trách); trống = hôm nay. */
    @IsOptional()
    @IsDateString()
    ownersEffectiveFrom?: string

    /** Ngày áp dụng riêng từng vai trò (mỗi người phụ trách đổi một ngày khác nhau); thiếu vai trò nào thì theo ownersEffectiveFrom. */
    @IsOptional()
    @ValidateNested()
    @Type(() => OwnerEffectiveDatesDto)
    ownerEffectiveDates?: OwnerEffectiveDatesDto

    @IsOptional()
    @IsBoolean()
    isCustomer?: boolean

    @IsOptional()
    @IsBoolean()
    isSupplier?: boolean

    @IsOptional()
    @IsBoolean()
    isInternal?: boolean

    @IsOptional()
    @IsString()
    groupId?: string | null

    @IsOptional()
    @IsString()
    documentOwnerEmpId?: string | null

    /** Người quản lý khách; null = bỏ người quản lý. */
    @IsOptional()
    @IsString()
    managerOwnerEmpId?: string | null
}
