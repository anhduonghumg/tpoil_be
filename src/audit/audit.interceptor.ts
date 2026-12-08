import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { Observable, from, mergeMap, switchMap } from 'rxjs'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { MODULE_KEY } from '../common/decorators/module-name.decorator'
import { AUDIT_ENTITIES, LEGACY_MODULE_ENTITY } from './audit-catalog'
import { AUDIT_ACTION_KEY, AUDIT_ENTITY_KEY } from './audit.decorator'
import { diffAudit, recordAudit } from './audit-record'

const METHOD_ACTION: Record<string, string> = { POST: 'CREATE', PUT: 'UPDATE', PATCH: 'UPDATE', DELETE: 'DELETE' }
const EVENT_ACTIONS = new Set(['PASSWORD_RESET', 'IMPORT'])

/**
 * Nhật ký tự động cho các màn danh mục: đọc bản ghi trước và sau khi lưu, so theo danh mục trường,
 * chỉ ghi khi thao tác thành công và có thay đổi thật. Lỗi ghi nhật ký không làm hỏng thao tác.
 *
 * Quy tắc:
 * - Route con (POST/DELETE /:id/...) là sửa đối tượng cha → so trước/sau, không đổi gì thì không ghi.
 * - Chỉ ghi "Xóa" khi đọc lại thấy bản ghi đã không còn.
 * - POST không có id: chỉ ghi "Tạo mới" khi đọc được bản ghi vừa tạo; handler gắn @AuditAction thì luôn ghi.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
    private readonly logger = new Logger(AuditInterceptor.name)

    constructor(
        private readonly prisma: PrismaService,
        private readonly reflector: Reflector,
    ) {}

    intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
        const req = ctx.switchToHttp().getRequest<any>()
        const res = ctx.switchToHttp().getResponse<any>()
        const method = String(req.method).toUpperCase()
        if (!METHOD_ACTION[method]) return next.handle()

        const targets = [ctx.getHandler(), ctx.getClass()]
        const explicit = this.reflector.get<string>(AUDIT_ACTION_KEY, ctx.getHandler())
        if (explicit === 'SKIP') return next.handle()
        const legacy = this.reflector.getAllAndOverride<string>(MODULE_KEY, targets)
        const entityType = this.reflector.getAllAndOverride<string>(AUDIT_ENTITY_KEY, targets) ?? (legacy ? LEGACY_MODULE_ENTITY[legacy] : undefined)
        if (!entityType) return next.handle()

        const def = AUDIT_ENTITIES[entityType]
        const id: string | undefined = req.params?.[def?.idParam ?? 'id']
        // Bản ghi đã xóa mềm (deletedAt) coi như không còn.
        const load = (key?: string) =>
            key && def?.load
                ? def
                      .load(this.prisma, key)
                      .then((o) => (o && !o.deletedAt ? o : null))
                      .catch(() => null)
                : Promise.resolve(null)

        return from(load(id)).pipe(
            switchMap((before) =>
                next.handle().pipe(
                    mergeMap(async (result: any) => {
                        try {
                            const key: string | undefined = id ?? pickId(result)
                            const after = await load(key)
                            let action = explicit ?? METHOD_ACTION[method]
                            if (!explicit) {
                                if (id && action === 'CREATE') action = 'UPDATE'
                                if (action === 'DELETE' && after) action = 'UPDATE'
                                if (action === 'CREATE' && !after) return result
                            }
                            const changes = diffAudit(entityType, before, action === 'DELETE' ? null : after)
                            // Lưu mà không đổi gì thì không ghi (trừ các hành động tự nó là sự kiện: đặt lại mật khẩu, nhập Excel…).
                            if (before && after && !changes.length && !EVENT_ACTIONS.has(action)) return result
                            const ids: unknown = req.body?.ids
                            await recordAudit(this.prisma, {
                                entityType,
                                action,
                                entityId: key ?? null,
                                before,
                                after: action === 'DELETE' ? null : after,
                                changes,
                                summary: action === 'IMPORT' ? importSummary(result) : !key && Array.isArray(ids) ? `${ids.length} bản ghi` : undefined,
                                actorId: req.user?.id ?? req.session?.auth?.userId ?? null,
                                request: {
                                    method,
                                    path: req.originalUrl || req.url,
                                    ip: req.ip,
                                    ua: req.headers?.['user-agent'],
                                    requestId: req.id || res.getHeader?.('x-request-id'),
                                    statusCode: res.statusCode ?? 200,
                                },
                            })
                        } catch (e) {
                            this.logger.warn(`Không ghi được nhật ký ${entityType}: ${String(e)}`)
                        }
                        return result
                    }),
                ),
            ),
        )
    }
}

function importSummary(result: any): string | null {
    const d = result?.data ?? result
    const n = d?.imported ?? d?.created ?? d?.total ?? d?.count
    return typeof n === 'number' ? `${n} dòng` : null
}

function pickId(result: any): string | undefined {
    const v = result?.id ?? result?.data?.id ?? result?.item?.id
    return typeof v === 'string' ? v : undefined
}
