import { SetMetadata } from '@nestjs/common'

export const AUDIT_ENTITY_KEY = 'audit:entity'
export const AUDIT_ACTION_KEY = 'audit:action'

/**
 * Bật nhật ký cho controller / handler: đối tượng theo src/audit/audit-catalog.ts.
 * Dùng kèm @UseInterceptors(AuditInterceptor).
 */
export const AuditEntity = (entityType: string) => SetMetadata(AUDIT_ENTITY_KEY, entityType)

/** Đặt tên hành động riêng cho handler (mặc định POST = CREATE, PUT/PATCH = UPDATE, DELETE = DELETE). */
export const AuditAction = (action: string) => SetMetadata(AUDIT_ACTION_KEY, action)
