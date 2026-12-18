import { BadRequestException, Inject, Injectable } from '@nestjs/common'
import axios from 'axios'
import { createHash } from 'node:crypto'
import type Redis from 'ioredis'
import { decryptSecret, encryptSecret } from 'src/common/crypto/secret-box'
import { QUEUE_CONN } from 'src/infra/queue/queue.tokens'
import { RedisSerialExecutor } from 'src/infra/queue/redis-serial-executor'
import { Prisma, type InputInvoiceConnection } from '@prisma/client'

type Credentials = Pick<InputInvoiceConnection, 'clientId' | 'taxCode' | 'username' | 'secureToken'>
export type Row = Record<string, any>
/** IN = hóa đơn đầu vào, OUT = hóa đơn đầu ra (cùng cấu trúc dữ liệu theo tài liệu MISA). */
export type Direction = 'IN' | 'OUT'
export const tax = (s: unknown) => (typeof s === 'string' ? s : '').replace(/[\s-]/g, '')
export const isoDay = (d = new Date()) => new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 10)
export function checkDates(from: string, to: string) {
    const valid = (s: string) => /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s)
    if (!valid(from) || !valid(to) || from > to || to > isoDay() || Date.parse(to) - Date.parse(from) > 365 * 86400000)
        throw new BadRequestException('Chọn khoảng ngày hợp lệ, tối đa 366 ngày và không vượt hôm nay.')
}
/** Ngày hóa đơn MISA (chuỗi có múi giờ) → ngày dương lịch, chặn ngày sai. */
export function invoiceDay(r: Row) {
    const issued = String(r.InvoiceDate ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(issued) || !Number.isFinite(Date.parse(issued)) || !new Date(issued).toISOString().startsWith(issued))
        throw new BadRequestException('Ngày hóa đơn không hợp lệ.')
    return issued
}
/** Đọc số tiền theo đúng loại tiền: ngoại tệ thì lấy trường nguyên tệ (hậu tố CC). */
export function moneyReader(r: Row) {
    const currency = String(r.CcyCode || 'VND').toUpperCase()
    const money = (key: string, optional = false) => {
        const value = r[key + (currency === 'VND' ? '' : 'CC')] ?? (optional ? 0 : undefined)
        if (!/^-?\d+(\.\d+)?$/.test(String(value)) || (typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER))
            throw new BadRequestException('Số tiền không hợp lệ hoặc thiếu giá trị nguyên tệ.')
        return new Prisma.Decimal(String(value))
    }
    return { currency, money }
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
export function unwrap(x: unknown): unknown {
    if (typeof x !== 'string' || !['[', '{'].includes(x.trim()[0])) return x
    try {
        return JSON.parse(x)
    } catch {
        throw new BadRequestException('MISA trả dữ liệu sai định dạng.')
    }
}
export function validId(x: unknown) {
    const id = (typeof x === 'string' || typeof x === 'number' ? String(x) : '').trim()
    if (!/^[\w-]{1,128}$/.test(id)) throw new BadRequestException('MISA thiếu mã định danh hợp lệ.')
    return id
}
export function organizations(rows: unknown) {
    const found = new Map<string, string>()
    function visit(list: unknown, depth: number) {
        if (!Array.isArray(list) || depth > 12) throw new BadRequestException('Danh sách tổ chức MISA không hợp lệ.')
        for (const row of list) {
            const id = validId(row.Id ?? row.OrganizationId)
            found.set(id, String(row.Name || row.OrganizationName || id))
            if (row.Children) visit(row.Children, depth + 1)
        }
    }
    visit(rows, 0)
    if (!found.size) throw new BadRequestException('Không có tổ chức MISA khả dụng.')
    return [...found].map(([id, name]) => ({ id, name }))
}
@Injectable()
export class MisaInput {
    constructor(
        private serial: RedisSerialExecutor,
        @Inject(QUEUE_CONN) private redis: Redis,
    ) {}
    private async request(c: Credentials, path: string, extra: Record<string, string>, params?: Row, body?: Row): Promise<unknown> {
        const auth = path === 'validateuser' || path === 'auth/jwttoken'
        const key = 'input-misa:' + hash(c.clientId.toLowerCase())
        return this.serial.run(key, 2100, async () => {
            const block = key + ':blocked'
            const wait = await this.redis.get(block)
            if (wait) throw new BadRequestException(wait)
            if (auth && !(await this.redis.set(key + ':' + path, '1', 'PX', 6500, 'NX')))
                throw new BadRequestException('Vui lòng đợi vài giây trước khi xác thực lại.')
            const response = await axios
                .request({
                    baseURL: 'https://developer.misa.vn/apis/meinvoicebot/v1/',
                    url: path,
                    method: auth ? 'POST' : 'GET',
                    headers: { ClientID: c.clientId, ...extra },
                    params,
                    data: body,
                    timeout: 20000,
                    maxRedirects: 0,
                    maxContentLength: 32 * 1024 * 1024,
                    validateStatus: () => true,
                })
                .catch(() => null)
            if (!response) throw new BadRequestException('Không thể kết nối MISA. Kiểm tra mạng và thử lại sau.')
            const r = response.data
            const code = String(r?.ErrorCode ?? '')
            if (response.status === 429 || ['TooManyRequests', 'KeyBlocked', 'KeyPermanentlyBlocked'].includes(code)) {
                const permanent = code === 'KeyPermanentlyBlocked'
                const until = Math.max(
                    Date.now() + 60000,
                    Date.parse(String(r?.RetryAt)) || Date.now() + (code === 'KeyBlocked' ? 7200000 : 60000),
                )
                const message = permanent
                    ? 'Khóa API bị chặn. Liên hệ MISA trước khi kết nối lại.'
                    : 'MISA giới hạn kết nối đến ' + new Date(until).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })
                if (permanent) await this.redis.set(block, message)
                else await this.redis.set(block, message, 'PX', Math.ceil(until - Date.now()))
                throw new BadRequestException(message)
            }
            if (response.status < 200 || response.status >= 300 || r?.Success !== true || r.Data == null) {
                if ([401, 403].includes(response.status)) await this.redis.del(this.jwtKey(c))
                throw new BadRequestException(
                    auth || [401, 403].includes(response.status)
                        ? 'Xác thực MISA thất bại. Kiểm tra cấu hình và quyền truy cập.'
                        : 'MISA từ chối yêu cầu hoặc phản hồi không hợp lệ (HTTP ' + response.status + ').',
                )
            }
            return unwrap(r.Data)
        })
    }
    private jwtKey(c: Credentials) {
        return 'input-jwt:' + hash(JSON.stringify([c.clientId, c.taxCode, c.username, c.secureToken]))
    }
    async jwt(c: Credentials): Promise<string> {
        const key = this.jwtKey(c)
        return this.serial.run(key, 0, async () => {
            const cached = decryptSecret(await this.redis.get(key))
            if (cached) return cached
            const secure = decryptSecret(c.secureToken)
            if (!secure) throw new BadRequestException('Cần kết nối lại MISA.')
            const data = await this.request(c, 'auth/jwttoken', { CompanyTaxCode: c.taxCode, Username: c.username, SecureToken: secure })
            if (!data || typeof data !== 'object' || !('AccessToken' in data) || !('ExpiredAt' in data))
                throw new BadRequestException('MISA thiếu dữ liệu xác thực.')
            const ttl = Date.parse(String(data.ExpiredAt)) - Date.now() - 60000
            if (typeof data.AccessToken !== 'string' || !data.AccessToken || !(ttl > 0))
                throw new BadRequestException('JWT MISA không hợp lệ hoặc đã hết hạn.')
            await this.redis.set(key, encryptSecret(data.AccessToken), 'PX', Math.floor(ttl))
            return data.AccessToken
        })
    }
    async discover(clientId: string, taxCode: string, username: string, password: string) {
        const c = { clientId, taxCode, username, secureToken: '' }
        const data = await this.request(c, 'validateuser', { CompanyTaxCode: taxCode, UserName: username }, undefined, {
            PassWord: password,
        })
        const split = typeof data === 'string' ? data.indexOf(';') : -1
        if (typeof data !== 'string' || split < 1 || !data.slice(split + 1)) throw new BadRequestException('Thiếu mã kết nối MISA.')
        c.secureToken = encryptSecret(data.slice(split + 1))
        const headers = { Authorization: 'Bearer ' + (await this.jwt(c)) }
        const sub = await this.request(c, 'subscribers/code/' + encodeURIComponent(taxCode), headers)
        if (!sub || typeof sub !== 'object' || !('Id' in sub)) throw new BadRequestException('MISA thiếu thông tin doanh nghiệp.')
        const subscriber = validId(sub.Id)
        if ('TaxCode' in sub && sub.TaxCode && tax(sub.TaxCode) !== tax(taxCode))
            throw new BadRequestException('MST đăng ký MISA không trùng pháp nhân.')
        const orgs = organizations(await this.request(c, subscriber + '/organizations', headers))
        return { ...c, subscriber, orgs }
    }
    async page(c: InputInvoiceConnection, params: Row, direction: Direction = 'IN') {
        const path = validId(c.subscriber) + '/' + validId(c.org) + (direction === 'OUT' ? '/OutInvoices/modified' : '/invoices/v2/modified')
        const data = await this.request(c, path, { Authorization: 'Bearer ' + (await this.jwt(c)) }, params)
        const envelope = data as Row | null
        const rows = Array.isArray(data) ? data : unwrap(envelope?.Data ?? envelope?.Invoices ?? envelope?.Items)
        if (!Array.isArray(rows) || rows.length > 100) throw new BadRequestException('Sai cấu trúc danh sách hóa đơn MISA.')
        const total = envelope?.Total == null ? null : Number(envelope.Total)
        if (total !== null && (!Number.isSafeInteger(total) || total < 0)) throw new BadRequestException('Tổng số hóa đơn không hợp lệ.')
        return { rows: rows as Row[], total }
    }
}
