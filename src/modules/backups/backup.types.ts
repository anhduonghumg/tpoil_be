export type BackupScope = 'DATABASE' | 'DATABASE_FILES'
export type BackupStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED'

export interface BackupRecord {
    id: string
    name: string
    scope: BackupScope
    trigger: 'MANUAL' | 'SCHEDULED'
    status: BackupStatus
    createdAt: string
    startedAt?: string
    completedAt?: string
    size?: number
    checksum?: string
    verifiedAt?: string
    verification?: 'VALID' | 'INVALID'
    actorId?: string
    note?: string
    error?: string
    stage?: string
    directory?: string
}

export interface BackupPolicy {
    enabled: boolean
    time: string
    retentionDays: number
    scope: BackupScope
    timezone: 'Asia/Ho_Chi_Minh'
    directory?: string
}

export const BACKUP_QUEUE = 'system-backups'
export const BACKUP_SCHEDULE = 'daily-backup'
export const DEFAULT_BACKUP_POLICY: BackupPolicy = {
    enabled: false,
    time: '02:00',
    retentionDays: 30,
    scope: 'DATABASE',
    timezone: 'Asia/Ho_Chi_Minh',
}
