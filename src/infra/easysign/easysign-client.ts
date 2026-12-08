import { Injectable, Logger } from '@nestjs/common'

/**
 * Cổng EasySign (EasyCA) — ký số tập trung trên HSM qua Web API.
 * Tài liệu: docs/Tài liệu tích hợp EasySign.docx. Những điều đã thử trên bản demo (05/12/2026):
 * - Token JWT sống 24 giờ.
 * - `extraInfo.pageNum` bắt buộc dù tài liệu ghi không bắt buộc.
 * - Tọa độ ô ký là góc dưới-trái, đơn vị point PDF (Rect = [x, y, x+w, y+h]).
 * - Lỗi trả HTTP 400 kèm { status: -1, errorCode, msg } — msg đã là tiếng Việt.
 * - Ký kiểu nối thêm: PDF đã ký bắt đầu đúng bằng các byte PDF gửi lên.
 *
 * Không bao giờ ghi PIN, mật khẩu, token hay nội dung PDF vào log.
 */

export type EasySignConnection = {
    /** Khóa cache token — đổi khi cấu hình đổi (VD `TEST:3`). */
    key: string
    baseUrl: string
    username: string
    password: string
}

export type EasySignToken = { serial: string; pin: string }

export type EasySignSlot = { page: number; x: number; y: number; width: number; height: number }

export type EasySignTemplate = {
    id: number
    name: string | null
    width: number
    height: number
    thumbnail: string | null
}

export type EasySignCertificateCheck = {
    issuer: string
    subjectDn: string
    validFrom: string
    validTo: string
    revocationStatus: string
    signTimeStatus: string
    currentStatus: string
    easyCACert: boolean
}

export type EasySignSignatureCheck = {
    coverWholeDocument: boolean
    revision: number
    totalRevision: number
    signTime: string | null
    weakAlgorithm?: boolean
    integrity: boolean
    certificateVfDTOs: EasySignCertificateCheck[]
}

type Envelope<T> = { status: number; errorCode?: number; msg?: string | null; data: T }

export class EasySignError extends Error {
    constructor(
        message: string,
        readonly code: string,
        readonly providerStatus?: number,
        readonly providerCode?: number,
    ) {
        super(message)
    }
}

const TIMEOUT_MS = 60_000
/** Đăng nhập lại sớm hơn hạn token một chút để không gửi token vừa hết hạn. */
const TOKEN_SAFETY_MS = 5 * 60_000

const SIGN_STATUS_MESSAGES: Record<number, string> = {
    [-1]: 'Không tìm thấy chứng thư số, chứng thư đã hết hạn/thu hồi, hoặc không thấy khóa trên HSM.',
    9: 'Chứng thư số lỗi. Kiểm tra lại serial và PIN.',
    10: 'Ký PDF bị lỗi trên EasySign.',
    13: 'Mã PIN chứng thư số không chính xác.',
}

function jwtExpiry(token: string): number | null {
    try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
        return typeof payload.exp === 'number' ? payload.exp * 1000 : null
    } catch {
        return null
    }
}

@Injectable()
export class EasySignClient {
    private readonly logger = new Logger(EasySignClient.name)
    private readonly tokens = new Map<string, { token: string; expiresAt: number }>()

    invalidate(key?: string) {
        if (key) this.tokens.delete(key)
        else this.tokens.clear()
    }

    /** Đăng nhập lấy token mới (không dùng cache) — dùng cho nút kiểm tra kết nối. */
    async authenticate(conn: EasySignConnection): Promise<{ expiresAt: Date }> {
        this.tokens.delete(conn.key)
        const token = await this.token(conn)
        return { expiresAt: new Date(token.expiresAt) }
    }

    async signPdf(
        conn: EasySignConnection,
        input: { pdf: Buffer; name: string; slot: EasySignSlot; image?: string | null },
        cert: EasySignToken,
        otpCode?: string,
    ): Promise<Buffer> {
        const body = {
            signingRequestContents: [
                {
                    data: input.pdf.toString('base64'),
                    documentName: input.name,
                    location: {
                        visibleX: Math.round(input.slot.x),
                        visibleY: Math.round(input.slot.y),
                        visibleWidth: Math.round(input.slot.width),
                        visibleHeight: Math.round(input.slot.height),
                    },
                    extraInfo: { pageNum: input.slot.page },
                    ...(input.image ? { imageSignature: input.image } : {}),
                },
            ],
            tokenInfo: { serial: cert.serial, pin: cert.pin },
            optional: { hashAlgorithm: 'SHA256', ...(otpCode ? { otpCode } : {}) },
        }
        const data = await this.call<string>(conn, '/api/sign/pdf', { method: 'POST', json: body }, SIGN_STATUS_MESSAGES)
        if (typeof data !== 'string' || !data) throw new EasySignError('EasySign không trả về PDF đã ký.', 'EASYSIGN_EMPTY_RESULT')
        return Buffer.from(data, 'base64')
    }

    async verifyPdf(conn: EasySignConnection, pdf: Buffer): Promise<EasySignSignatureCheck[]> {
        const form = new FormData()
        form.append('file', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), 'signed.pdf')
        const data = await this.call<{ signatureVfDTOs?: EasySignSignatureCheck[] }>(conn, '/api/verification/pdf', {
            method: 'POST',
            form,
        })
        return data?.signatureVfDTOs ?? []
    }

    /** Chứng thư (DER) theo serial + PIN — sai PIN/serial là lỗi, nên dùng để kiểm tra khi khai báo. */
    async getCertificate(conn: EasySignConnection, cert: EasySignToken): Promise<Buffer> {
        const query = new URLSearchParams({ serial: cert.serial, pin: cert.pin })
        const data = await this.call<string>(conn, `/api/certificate/get?${query}`, { method: 'GET' }, SIGN_STATUS_MESSAGES)
        if (typeof data !== 'string' || !data) throw new EasySignError('EasySign không trả về chứng thư.', 'EASYSIGN_EMPTY_RESULT')
        return Buffer.from(data, 'base64')
    }

    async templates(conn: EasySignConnection): Promise<EasySignTemplate[]> {
        const query = new URLSearchParams({ username: conn.username })
        const data = await this.call<any[]>(conn, `/api/signature-templates/getByUserName?${query}`, { method: 'GET' })
        return (Array.isArray(data) ? data : []).map((row) => ({
            id: Number(row.id),
            name: row.templateName ?? null,
            width: Number(row.width) || 0,
            height: Number(row.height) || 0,
            thumbnail: typeof row.thumbnail === 'string' ? row.thumbnail : null,
        }))
    }

    /** Ảnh chữ ký (PNG base64) dựng theo mẫu và thông tin chứng thư. */
    async templateImage(conn: EasySignConnection, cert: EasySignToken, templateId: number): Promise<string> {
        const query = new URLSearchParams({ serial: cert.serial, pin: cert.pin, templateId: String(templateId) })
        const data = await this.call<string>(conn, `/api/certificate/getImageByTemplateId?${query}`, { method: 'GET' }, SIGN_STATUS_MESSAGES)
        if (typeof data !== 'string' || !data) throw new EasySignError('EasySign không trả về ảnh chữ ký.', 'EASYSIGN_EMPTY_RESULT')
        return data
    }

    private async token(conn: EasySignConnection) {
        const cached = this.tokens.get(conn.key)
        if (cached && cached.expiresAt - TOKEN_SAFETY_MS > Date.now()) return cached
        const res = await this.fetch(conn, '/api/authenticate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: conn.username, password: conn.password, rememberMe: false }),
        })
        const body = await res.json().catch(() => null)
        const token = body?.id_token
        if (!res.ok || typeof token !== 'string') {
            throw new EasySignError(
                res.status === 401 || res.status === 400
                    ? 'Sai tài khoản hoặc mật khẩu EasySign.'
                    : `Đăng nhập EasySign thất bại (HTTP ${res.status}).`,
                'EASYSIGN_AUTH_FAILED',
            )
        }
        const entry = { token, expiresAt: jwtExpiry(token) ?? Date.now() + 60 * 60_000 }
        this.tokens.set(conn.key, entry)
        return entry
    }

    private async call<T>(
        conn: EasySignConnection,
        path: string,
        init: { method: 'GET' | 'POST'; json?: unknown; form?: FormData },
        statusMessages: Record<number, string> = {},
        retried = false,
    ): Promise<T> {
        const { token } = await this.token(conn)
        const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
        if (init.json !== undefined) headers['Content-Type'] = 'application/json'
        const res = await this.fetch(conn, path, {
            method: init.method,
            headers,
            body: init.json !== undefined ? JSON.stringify(init.json) : init.form,
        })
        if (res.status === 401 && !retried) {
            this.tokens.delete(conn.key)
            return this.call(conn, path, init, statusMessages, true)
        }
        // 204 No Content: máy chủ thật trả khi không có gì (VD tài khoản chưa có mẫu chữ ký) — không phải lỗi.
        // Bên gọi tự xử lý kết quả rỗng (danh sách → [], kết quả bắt buộc → báo lỗi riêng).
        if (res.status === 204) return null as T
        const body = (await res.json().catch(() => null)) as Envelope<T> | null
        if (!body || typeof body.status !== 'number') {
            throw new EasySignError(`EasySign trả về dữ liệu không hợp lệ (HTTP ${res.status}).`, 'EASYSIGN_BAD_RESPONSE')
        }
        if (!res.ok || body.status !== 0) {
            const message = body.msg?.trim() || statusMessages[body.status] || `EasySign báo lỗi (mã ${body.status}).`
            this.logger.warn(`EasySign ${path.split('?')[0]} lỗi: HTTP ${res.status}, status ${body.status}, code ${body.errorCode ?? '-'}`)
            throw new EasySignError(message, 'EASYSIGN_REJECTED', body.status, body.errorCode)
        }
        return body.data
    }

    private async fetch(conn: EasySignConnection, path: string, init: RequestInit) {
        try {
            return await fetch(`${conn.baseUrl.replace(/\/+$/, '')}${path}`, {
                ...init,
                signal: AbortSignal.timeout(TIMEOUT_MS),
            })
        } catch (error) {
            const timeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
            throw new EasySignError(
                timeout ? 'EasySign không phản hồi kịp. Thử lại sau ít phút.' : 'Không kết nối được tới EasySign.',
                timeout ? 'EASYSIGN_TIMEOUT' : 'EASYSIGN_UNREACHABLE',
            )
        }
    }
}
