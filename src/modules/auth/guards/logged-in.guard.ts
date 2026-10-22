import { Injectable, CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common'
import { Observable } from 'rxjs'

/** Tên cookie phiên — phải khớp `name` trong cấu hình express-session ở main.ts. */
const SESSION_COOKIE = 'sid'
const SESSION_COOKIE_RE = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=`)

@Injectable()
export class LoggedInGuard implements CanActivate {
    canActivate(context: ExecutionContext): boolean | Promise<boolean> | Observable<boolean> {
        const req = context.switchToHttp().getRequest()
        if (req.isAuthenticated?.() === true) return true

        // Không có cookie phiên = chưa từng đăng nhập (hoặc đã đăng xuất) → không phải "hết phiên".
        // Frontend dựa vào mã này để chuyển thẳng về màn login thay vì bật hộp thoại "Phiên đã hết hạn".
        const hasSessionCookie = SESSION_COOKIE_RE.test(req.headers?.cookie ?? '')
        if (!hasSessionCookie) {
            throw new UnauthorizedException({ code: 'NOT_AUTHENTICATED', message: 'Chưa đăng nhập' })
        }
        throw new UnauthorizedException({ code: 'SESSION_EXPIRED', message: 'Phiên làm việc đã hết hạn' })
    }
}
