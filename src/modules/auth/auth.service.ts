import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common'
import * as bcrypt from 'bcrypt'
import { PinoLogger } from 'nestjs-pino'
import { AppException } from 'src/common/errors/app-exception'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { AuthSessionData } from 'src/common/auth/auth-session.types'
import { RbacService } from '../rbac/rbac.service'
import { recordAudit } from 'src/audit/audit-record'

@Injectable()
export class AuthService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly rbacService: RbacService,
        private readonly logger: PinoLogger,
    ) {
        this.logger.setContext(AuthService.name)
    }

    /**
     * Được LocalStrategy gọi để validate tài khoản đăng nhập
     */
    // async validateUser(identifier: string, password: string): Promise<{ id: string; email: string; name: string | null } | null> {
    //     const user = await this.prisma.user.findUnique({ where: { identifier } })

    //     if (!user || !user.isActive) {
    //         return null
    //     }

    //     const ok = await bcrypt.compare(password, user.password)
    //     if (!ok) {
    //         return null
    //     }

    //     // Chỉ trả thông tin cơ bản cho Passport, không nhét quyền vào đây
    //     return { id: user.id, email: user.email, name: user.name }
    // }

    async validateUser(identifier: string, password: string): Promise<{ id: string; email: string; name: string | null } | null> {
        const idf = identifier?.trim()
        if (!idf) return null

        const user = await this.prisma.user.findFirst({
            where: {
                OR: [{ email: idf }, { username: idf }],
            },
            select: { id: true, email: true, username: true, name: true, password: true, isActive: true },
        })

        if (!user || !user.isActive) return null

        const ok = await bcrypt.compare(password, user.password)
        if (!ok) return null

        // Passport session: trả tối thiểu
        return { id: user.id, email: user.email, name: user.name }
    }

    async findUserById(id: string) {
        const user = await this.prisma.user.findUnique({
            where: { id },
            select: { id: true, email: true, name: true, isActive: true },
        })

        if (!user) {
            throw AppException.notFound('Không tìm thấy thông tin tài khoản trên hệ thống!', { id })
        }

        if (!user.isActive) {
            throw AppException.forbidden('User inactive', { id })
        }

        return user
    }

    /**
     * Nhật ký hệ thống cho đăng nhập / đăng nhập sai / đăng xuất / đổi mật khẩu. Lỗi ghi không chặn đăng nhập.
     * Đăng nhập sai mà tên đăng nhập có thật thì gắn vào tài khoản đó (xem được trong lịch sử tài khoản).
     */
    async auditAuth(
        action: 'LOGIN' | 'LOGIN_FAILED' | 'LOGOUT' | 'PASSWORD_CHANGE',
        p: { userId?: string | null; identifier?: string; ip?: string; ua?: string; path?: string },
    ): Promise<void> {
        try {
            const idf = p.identifier?.trim()
            const user = p.userId
                ? await this.prisma.user.findUnique({ where: { id: p.userId }, select: { id: true, username: true, name: true } })
                : idf
                  ? await this.prisma.user.findFirst({ where: { OR: [{ email: idf }, { username: idf }] }, select: { id: true, username: true, name: true } })
                  : null
            await recordAudit(this.prisma, {
                entityType: 'USER',
                action,
                entityId: user?.id ?? null,
                entityCode: user?.username ?? idf ?? null,
                entityName: user?.name ?? null,
                actorId: action === 'LOGIN_FAILED' ? null : (p.userId ?? null),
                summary: action === 'LOGIN_FAILED' ? (user ? 'Sai mật khẩu hoặc tài khoản bị khóa' : `Tên đăng nhập không tồn tại: ${idf ?? ''}`) : null,
                request: { method: 'POST', path: p.path, ip: p.ip, ua: p.ua },
            })
        } catch (e: unknown) {
            this.logger.warn({ msg: 'audit_auth_failed', action, err: e instanceof Error ? e.message : String(e) })
        }
    }

    async recordAttempt(email: string, ok: boolean, username: string, ip?: string, ua?: string): Promise<void> {
        try {
            await this.prisma.loginAttempt.create({ data: { email, ok, ip, ua, username } })
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e)
            this.logger.warn({ msg: 'record_attempt_failed', email, err: message })
        }
    }

    async updateProfile(userId: string, name: string) {
        const result = await this.prisma.user.updateMany({
            where: { id: userId, isActive: true },
            data: { name: name.trim() },
        })
        if (!result.count) throw new ForbiddenException('Tài khoản không còn hoạt động')
        return this.findUserById(userId)
    }

    async changePassword(userId: string, currentPassword: string, newPassword: string) {
        const user = await this.prisma.user.findUnique({
            where: { id: userId },
            select: { password: true, isActive: true },
        })
        if (!user?.isActive) throw new ForbiddenException('Tài khoản không còn hoạt động')
        // A wrong current password is a form error, not an expired login session.
        if (!await bcrypt.compare(currentPassword, user.password)) {
            throw new BadRequestException('Mật khẩu hiện tại không đúng')
        }
        if (await bcrypt.compare(newPassword, user.password)) {
            throw new BadRequestException('Mật khẩu mới phải khác mật khẩu hiện tại')
        }
        const password = await bcrypt.hash(newPassword, 10)
        // Do not overwrite another password change/reset that completed while hashing.
        const result = await this.prisma.user.updateMany({
            where: { id: userId, isActive: true, password: user.password },
            data: { password },
        })
        if (!result.count) {
            throw new ConflictException('Mật khẩu đã thay đổi. Vui lòng nhập lại mật khẩu hiện tại')
        }
        return { ok: true }
    }

    // async recordAttempt(identifier: string, ok: boolean, ip?: string, ua?: string): Promise<void> {
    //     try {
    //         await this.prisma.loginAttempt.create({
    //             data: {
    //                 username: identifier,
    //                 email: identifier,
    //                 ok,
    //                 ip,
    //                 ua,
    //             },
    //         })
    //     } catch (e: unknown) {
    //         const message = e instanceof Error ? e.message : String(e)
    //         this.logger.warn({ msg: 'record_attempt_failed', identifier, err: message })
    //     }
    // }

    async updateLastLogin(userId: string): Promise<void> {
        try {
            await this.prisma.user.update({
                where: { id: userId },
                data: { lastLoginAt: new Date() },
            })
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e)
            this.logger.warn({ msg: 'update_last_login_failed', userId, err: message })
        }
    }

    /**
     * Build AuthSessionData (roles + permissions + scopes) từ userId
     */
    async buildAuthSession(userId: string): Promise<AuthSessionData> {
        const auth = await this.rbacService.buildAuthSession(userId)

        if (!auth) {
            throw AppException.forbidden('Tài khoản không có quyền hoặc đã bị vô hiệu hoá', { userId })
        }

        return auth
    }
}
