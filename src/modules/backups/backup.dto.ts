import { Type } from 'class-transformer'
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator'
import type { BackupScope } from './backup.types'

export class CreateBackupDto {
    @IsIn(['DATABASE', 'DATABASE_FILES'])
    scope: BackupScope

    @IsOptional()
    @IsString()
    @MaxLength(250)
    note?: string
}

export class BackupQueryDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page = 1

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(100)
    pageSize = 10

    @IsOptional()
    @IsString()
    @MaxLength(250)
    keyword?: string

    @IsOptional()
    @IsIn(['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED'])
    status?: string

    @IsOptional()
    @IsIn(['MANUAL', 'SCHEDULED'])
    trigger?: string
}

export class BackupPolicyDto {
    @IsOptional()
    @IsString()
    @MaxLength(1024)
    directory?: string

    @IsBoolean()
    enabled: boolean

    @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
    time: string

    @IsInt()
    @Min(7)
    @Max(365)
    retentionDays: number

    @IsIn(['DATABASE', 'DATABASE_FILES'])
    scope: BackupScope
}
