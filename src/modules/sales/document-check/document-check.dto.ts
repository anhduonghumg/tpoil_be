import { Type } from 'class-transformer'
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator'
import { REPRINT_REASON_KEYS, type ReprintReason } from './document-check.reasons'
import type { DocumentCheckStatusFilter, DocumentCheckTab } from './document-check-query.service'

const REASON_KEYS = REPRINT_REASON_KEYS
const DAY = /^\d{4}-\d{2}-\d{2}$/

/** Lý do in lại — các lệnh in giấy chứng từ được theo dõi đều nhận thêm hai trường này. */
export class PaperPrintReasonDto {
    @IsOptional() @IsIn(REASON_KEYS) reason?: ReprintReason
    @IsOptional() @IsString() @MaxLength(500) note?: string
}

export class RefreshDocumentCheckDto {
    @Matches(/^\d{4}-\d{2}$/) month!: string
    /** Trống = mọi khách có phát sinh trong tháng. */
    @IsOptional() @IsUUID() customerPartyId?: string
}

/** Chọn theo bộ (khách × tháng) hoặc theo từng tờ. */
export class DocumentCheckMarkDto {
    @IsOptional() @IsArray() @ArrayMaxSize(500) @IsUUID(undefined, { each: true }) setIds?: string[]
    @IsOptional() @IsArray() @ArrayMaxSize(2000) @IsUUID(undefined, { each: true }) itemIds?: string[]
    @Matches(DAY) date!: string
    @IsOptional() @IsString() @MaxLength(500) note?: string
}

export class PaperScanDto {
    @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @IsString({ each: true }) @MaxLength(80, { each: true }) codes!: string[]
    @Matches(DAY) date!: string
    @IsOptional() @IsString() @MaxLength(500) note?: string
}

export class UndoReceivedDto {
    @IsUUID() itemId!: string
    @IsString() @MaxLength(500) note!: string
}

const MONTH = /^\d{4}-\d{2}$/

export class ListDocumentCheckQueryDto {
    @IsOptional() @IsIn(['incomplete', 'complete', 'all']) tab?: DocumentCheckTab
    @IsOptional() @Matches(MONTH) monthFrom?: string
    @IsOptional() @Matches(MONTH) monthTo?: string
    @IsOptional() @IsString() @MaxLength(100) keyword?: string
    @IsOptional() @IsUUID() customerPartyId?: string
    @IsOptional() @IsUUID() salesOwnerEmpId?: string
    @IsOptional() @IsUUID() accountingOwnerEmpId?: string
    @IsOptional() @IsIn(['unprinted', 'unmailed', 'overdue', 'stale', 'reprinted', 'unconfirmed', 'mismatch']) status?: DocumentCheckStatusFilter
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(365) overdueDays?: number
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) pageSize?: number
}

export class UpdateDocumentSetNoteDto {
    @IsOptional() @IsString() @MaxLength(2000) note?: string | null
}

class LegacyImportRowDto {
    @IsInt() rowNo!: number
    @IsString() @MaxLength(300) companyName!: string
    @IsString() @MaxLength(100) partnerCode!: string
    @Matches(MONTH) month!: string
    @IsString() @MaxLength(10) lot!: string
    @IsString() @MaxLength(10) retail!: string
    @IsString() @MaxLength(10) delivery!: string
    @IsString() @MaxLength(10) consignment!: string
    @IsString() @MaxLength(100) statusText!: string
    @IsString() @MaxLength(100) printStatus!: string
    @IsString() @MaxLength(200) manager!: string
    @IsString() @MaxLength(200) accountant!: string
    @IsString() @MaxLength(200) printer!: string
    @IsOptional() @Matches(DAY) mailedAt!: string | null
    @IsOptional() @Matches(DAY) receivedAt!: string | null
    @IsString() @MaxLength(2000) note!: string
    @IsUUID() customerPartyId!: string
    @IsOptional() @IsString() customerCode!: string | null
}

export class CommitLegacyImportDto {
    @IsArray() @ArrayMinSize(1) @ArrayMaxSize(5000) @ValidateNested({ each: true }) @Type(() => LegacyImportRowDto) rows!: LegacyImportRowDto[]
    @IsOptional() @IsString() @MaxLength(255) fileName?: string
}

export class PrintDocumentSetsDto extends PaperPrintReasonDto {
    @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @IsUUID(undefined, { each: true }) setIds!: string[]
    /** In cả tờ đã đủ (mặc định chỉ tờ chưa đủ). */
    @IsOptional() @IsBoolean() includeComplete?: boolean
    @IsOptional() @IsString() @MaxLength(120) repAName?: string
    @IsOptional() @IsString() @MaxLength(120) repATitle?: string
}

export class ConfirmDocumentSetsDto {
    @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID(undefined, { each: true }) setIds!: string[]
    /** COMPLETE | INCOMPLETE; null = bỏ xác nhận. */
    @ValidateIf((_, value) => value !== null) @IsIn(['COMPLETE', 'INCOMPLETE']) status!: 'COMPLETE' | 'INCOMPLETE' | null
    @IsString() @MaxLength(500) note!: string
}
