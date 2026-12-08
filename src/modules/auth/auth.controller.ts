import { Body, Controller, Get, HttpCode, Patch, Post, Req, Res, UseGuards } from '@nestjs/common'
import { LoggedInGuard } from './guards/logged-in.guard'
import { LoginDto } from './dto/login.dto'
import { AuthService } from './auth.service'
import { AuthGuard } from '@nestjs/passport'
import { PinoLogger } from 'nestjs-pino'
import { ChangePasswordDto, UpdateProfileDto } from './dto/profile.dto'
// import path from 'path'

@Controller('auth')
export class AuthController {
    constructor(
        private auth: AuthService,
        private readonly logger: PinoLogger,
    ) {
        this.logger.setContext(AuthController.name)
    }

    @HttpCode(200)
    @UseGuards(AuthGuard('local'))
    @Post('login')
    async login(@Req() req, @Body() dto: LoginDto) {
        await new Promise((resolve, reject) => {
            req.login(req.user, (err) => {
                if (err) return reject(err)
                resolve(true)
            })
        })

        await this.auth.recordAttempt(dto.identifier, true, dto.identifier, req.ip, req.headers['user-agent'] as string)
        await this.auth.updateLastLogin(req.user.id)
        await this.auth.auditAuth('LOGIN', { userId: req.user.id, ip: req.ip, ua: req.headers['user-agent'] as string, path: req.originalUrl })
        // this.logger.info({ msg: "Đăng nhập thành công!", userId: req.user.id, email: dto.email });

        try {
            const authSession = await this.auth.buildAuthSession(req.user.id)
            if (req.session) {
                req.session.auth = authSession

                await new Promise<void>((resolve, reject) => req.session.save((err) => (err ? reject(err) : resolve())))
            }
        } catch (e) {
            this.logger.error({ msg: 'build_auth_session_failed', userId: req.user.id, err: e?.message })
            throw e
        }

        return { user: req.user }
    }

    @HttpCode(200)
    @Post('logout')
    async logout(@Req() req, @Res({ passthrough: true }) res) {
        const sidName = 'sid'
        const userId: string | undefined = req.user?.id ?? req.session?.auth?.userId
        if (userId) await this.auth.auditAuth('LOGOUT', { userId, ip: req.ip, ua: req.headers['user-agent'] as string, path: req.originalUrl })
        await new Promise<void>((resolve) => req.logout(() => resolve()))
        await new Promise<void>((resolve) => req.session?.destroy(() => resolve()))
        res?.clearCookie(sidName, { httpOnly: true, sameSite: 'lax', secure: false })
        return { ok: true }
    }

    @UseGuards(LoggedInGuard)
    @Get('me')
    me(@Req() req) {
        return req.user
    }

    @UseGuards(LoggedInGuard)
    @Patch('me')
    updateProfile(@Req() req: { user: { id: string } }, @Body() dto: UpdateProfileDto) {
        return this.auth.updateProfile(req.user.id, dto.name)
    }

    @UseGuards(LoggedInGuard)
    @Patch('me/password')
    async changePassword(@Req() req: { user: { id: string }; ip?: string; headers?: Record<string, unknown> }, @Body() dto: ChangePasswordDto) {
        const result = await this.auth.changePassword(req.user.id, dto.currentPassword, dto.newPassword)
        await this.auth.auditAuth('PASSWORD_CHANGE', { userId: req.user.id, ip: req.ip, ua: req.headers?.['user-agent'] as string | undefined, path: '/auth/me/password' })
        return result
    }
}
