import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto'

/**
 * Mã hóa bí mật người dùng nhập trên màn (VD mật khẩu SMTP) trước khi lưu DB — DB bị sao lưu
 * hay đọc lén cũng không lộ mật khẩu. AES-256-GCM, khóa suy ra từ SETTINGS_SECRET (không có thì
 * dùng SESSION_SECRET). Đổi khóa thì bí mật cũ không giải mã được nữa: người dùng nhập lại.
 */
const PREFIX = 'v1'

function key() {
    const secret = process.env.SETTINGS_SECRET || process.env.SESSION_SECRET
    if (!secret) throw new Error('Thiếu SETTINGS_SECRET / SESSION_SECRET để mã hóa cài đặt.')
    return scryptSync(secret, 'tpoil-app-settings', 32)
}

export function encryptSecret(plain: string) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key(), iv)
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    return [PREFIX, iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':')
}

/** Trả null nếu không giải mã được (khóa đã đổi / dữ liệu hỏng) để nơi gọi báo người dùng nhập lại. */
export function decryptSecret(sealed: string | null | undefined): string | null {
    if (!sealed) return null
    const [prefix, iv, tag, data] = sealed.split(':')
    if (prefix !== PREFIX || !iv || !tag || !data) return null
    try {
        const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'))
        decipher.setAuthTag(Buffer.from(tag, 'base64'))
        return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8')
    } catch {
        return null
    }
}
