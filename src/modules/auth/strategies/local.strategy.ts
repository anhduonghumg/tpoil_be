import { Strategy } from 'passport-local'
import { PassportStrategy } from '@nestjs/passport'
import { Injectable } from '@nestjs/common'
import type { Request } from 'express'
import { AuthService } from '../auth.service'
import { AppException } from 'src/common/errors/app-exception'

@Injectable()
export class LocalStrategy extends PassportStrategy(Strategy) {
    constructor(private auth: AuthService) {
        super({ usernameField: 'identifier', passReqToCallback: true })
    }

    async validate(req: Request, identifier: string, password: string) {
        const user = await this.auth.validateUser(identifier, password)
        if (!user) {
            const ua = req.headers['user-agent'] as string | undefined
            await this.auth.recordAttempt(identifier, false, identifier, req.ip, ua)
            await this.auth.auditAuth('LOGIN_FAILED', { identifier, ip: req.ip, ua, path: req.originalUrl })
            throw AppException.unauthorized('Invalid credentials', { identifier })
        }
        return user
    }
}
