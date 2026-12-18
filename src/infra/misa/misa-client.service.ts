import { BadRequestException, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common'
import { InvoiceEnvironment, Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { decryptSecret, encryptSecret } from 'src/common/crypto/secret-box'
import { createHash, randomUUID } from 'crypto'
import { hostname } from 'os'
import { RedisSerialExecutor } from '../queue/redis-serial-executor'
import { amountInWords } from './amount-in-words'
import { DEFAULT_ADJUST_REPLACE_REASON } from './adjust-replace-reasons'

/**
 * Cổng API meInvoice mới (tài liệu MISA cập nhật 12/2026). Môi trường thử nghiệm và thật
 * DÙNG CHUNG địa chỉ này — chỉ khác tài khoản đăng nhập.
 */
export const MISA_GATEWAY_URL = 'https://developer.misa.vn/apis/itg/meinvoice'

/** Hình thức ký cổng mới nhận: 2 = MISA ký bằng HSM, 5 = hóa đơn máy tính tiền. */
export const MISA_SIGN_TYPES = [2, 5] as const

export type MisaInvoiceLine = {
    lineNo: number
    /** Mã hàng — in lên hóa đơn ở cột mã hàng nếu mẫu có. */
    itemCode?: string | null
    /** Nhãn thuế đóng băng lúc dựng hóa đơn; null thì suy từ taxRate. */
    taxRateName?: string | null
    description: string
    uom: string
    qty: string
    unitPrice: string
    discountAmount: string
    taxRate: string | null
    netAmount: string
    taxAmount: string
    lineTotal: string
}

export type MisaPublishRequest = {
    expectedProviderFingerprint?: string
    /** Our internal invoice number — MISA's RefID, stable across retries. */
    transactionId: string
    invoiceDate: string
    buyerCode?: string | null
    buyerName: string
    buyerTaxCode?: string | null
    buyerAddress?: string | null
    buyerEmail?: string | null
    currency: string
    subtotal: string
    discountTotal: string
    taxTotal: string
    grandTotal: string
    lines: MisaInvoiceLine[]
    /** Chỉ có ở hóa đơn điều chỉnh / thay thế: hóa đơn bị điều chỉnh hoặc bị thay thế. */
    adjustment?: MisaAdjustmentReference
}

export type MisaAdjustmentReference = {
    /** Mặc định ADJUSTMENT (ReferenceType 2); REPLACEMENT gửi ReferenceType 1. */
    kind?: 'ADJUSTMENT' | 'REPLACEMENT'
    /** Chỉ hóa đơn điều chỉnh có chiều; hóa đơn thay thế mang đủ số tiền, luôn dương. */
    direction?: 'INCREASE' | 'DECREASE'
    /** Mã lý do theo quy định CQT (adjust-replace-reasons.ts); MISA bắt buộc. */
    reasonCode?: number | null
    originalInvoiceNo: string
    originalTemplateNo: string
    originalSerial: string
    /** "YYYY-MM-DD" */
    originalInvoiceDate: string
    note: string
}

export type MisaPublishResult = {
    ok: boolean
    /** Present when MISA accepted the invoice. */
    invoiceNo?: string
    /** Mã giao dịch DO MISA sinh (khác RefID của mình) — khóa của xem / tải hóa đơn. */
    misaTransactionId?: string
    templateNo?: string
    serial?: string
    transactionId?: string
    errorCode?: string
    errorMessage?: string
    httpStatus?: number
    raw?: unknown
}

export type MisaStatusResult = {
    /** Whether MISA already holds a published invoice for this transaction key. */
    published: boolean
    /** MISA đang xử lý (StatusCode 0) — chưa có kết luận, không được gửi lại. */
    processing?: boolean
    invoiceNo?: string
    templateNo?: string
    serial?: string
    misaTransactionId?: string
    raw?: unknown
}

export type MisaTemplate = {
    invSeries: string
    templateNo: string | null
    name: string | null
    invoiceWithCode: boolean
    isInvoiceSummary: boolean
    inactive: boolean
}

/** Ký hiệu đang cấu hình (quy về năm kiểm tra) có trong danh sách MISA trả về không. */
export type MisaSerialCheck = { configured: string; expected: string; found: boolean }

export type MisaConnectionResult =
    | { ok: true; tokenExpiresAt: string; templates: MisaTemplate[]; year: number; serialCheck: MisaSerialCheck }
    | { ok: false; requiresOtp: true; userId: string; message: string }

/**
 * Mã lỗi MISA mà lần thử sau vẫn có thể thành công. Tài liệu viết sai chính tả
 * "InvoiceNumberNotCotinuous" — nhận cả hai cách viết.
 */
const RETRYABLE_ERROR_CODES = new Set([
    'InvoiceDuplicated',
    // Mã thực tế cổng mới trả khi gửi lại RefID đã có (tài liệu ghi InvoiceDuplicated).
    'DuplicateInvoiceRefID',
    'InvoiceNumberNotContinuous',
    'InvoiceNumberNotCotinuous',
    'TooManyRequests',
    'MISA_STILL_PROCESSING',
])

export function isRetryableMisaError(errorCode?: string | null) {
    return !!errorCode && RETRYABLE_ERROR_CODES.has(errorCode)
}

/** Lời giải thích tiếng Việt cho những mã lỗi kế toán hay gặp. */
const ERROR_HINTS: Record<string, string> = {
    TooManyRequests: 'MISA đang giới hạn số lần gọi. Đợi khoảng một phút rồi bấm Thử lại.',
    ExistsInvoiceNextYear: 'Ký hiệu này đã có hóa đơn của năm sau, không lập được hóa đơn mang ngày của năm trước.',
    APINotSupportTypeInvoice: 'MISA không nhận hình thức ký này qua API. Vào Cấu hình xuất hóa đơn, chọn "MISA ký bằng HSM".',
    InvoiceNumberNotContinuous: 'Số hóa đơn chưa liên tục do có lệnh phát hành khác chen vào. Bấm Thử lại.',
    InvoiceNumberNotCotinuous: 'Số hóa đơn chưa liên tục do có lệnh phát hành khác chen vào. Bấm Thử lại.',
    InvoiceDuplicated: 'Hóa đơn này đã được gửi MISA từ trước. Bấm Thử lại để hệ thống hỏi MISA và ghi nhận.',
    DuplicateInvoiceRefID: 'Hóa đơn này đã được gửi MISA từ trước. Bấm Thử lại để hệ thống hỏi MISA và ghi nhận.',
    InvoiceTemplateNotExist: 'Mẫu số / ký hiệu không có trên meInvoice. Kiểm tra ký hiệu trong Cấu hình xuất hóa đơn.',
}

function describeError(code: string | undefined, vendorMessage: string | undefined, fallback: string) {
    const hint = code ? ERROR_HINTS[code] : undefined
    if (hint && vendorMessage && vendorMessage !== hint) return `${hint} (MISA: ${vendorMessage})`
    return hint ?? vendorMessage ?? fallback
}

/**
 * Tách mẫu số và ký hiệu của hóa đơn gốc theo đúng dạng MISA nhận (NĐ 123): mẫu số 1 ký tự
 * ("1"), ký hiệu 6 ký tự ("C26TPL"). MISA trả về khi phát hành có lúc gộp cả hai thành
 * "1C26TPL" — gửi nguyên chuỗi đó làm OrgInvSeries thì bị từ chối Invalid_[Invoice.OrgInvSeries].
 */
export function splitInvoiceSeries(templateNo: string | null | undefined, serial: string | null | undefined) {
    const raw = (serial ?? '').trim()
    if (/^\d[A-Z0-9]{6}$/i.test(raw)) {
        return { templateNo: (templateNo ?? '').trim() || raw[0], series: raw.slice(1) }
    }
    return { templateNo: (templateNo ?? '').trim(), series: raw }
}

/**
 * Ký hiệu đúng năm của ngày hóa đơn: 1C26TYY + ngày 2027 → 1C27TYY. MISA nói tự đổi theo
 * InvDate, nhưng gửi sẵn đúng năm thì không phụ thuộc vào việc đó (và đúng cả ký hiệu lưu lại).
 */
export function seriesForDate(serial: string, invoiceDate: string) {
    const match = /^(\d[CK])(\d{2})([A-Z0-9]{3})$/i.exec(serial.trim())
    const year = /^\d{4}/.test(invoiceDate) ? invoiceDate.slice(2, 4) : null
    return match && year ? `${match[1]}${year}${match[3]}` : serial
}

/** Ký hiệu 6 ký tự: ký tự đầu C = có mã CQT, ký tự thứ tư M = hóa đơn máy tính tiền. */
function seriesKind(templateNo: string, serial: string) {
    const series = splitInvoiceSeries(templateNo, serial).series.toUpperCase()
    return { withCode: series.startsWith('C'), cashRegister: series.charAt(3) === 'M' }
}

/** MISA wraps many payloads as a JSON *string* inside the envelope; unwrap defensively. */
function parseEmbedded<T>(value: unknown): T | null {
    if (value == null) return null
    if (typeof value !== 'string') return value as T
    try {
        return JSON.parse(value) as T
    } catch {
        return null
    }
}

/** Đọc một trường không phân biệt hoa thường — tài liệu mới trả lẫn "Success" và "success". */
function pick<T = unknown>(source: unknown, key: string): T | undefined {
    if (!source || typeof source !== 'object') return undefined
    const record = source as Record<string, unknown>
    if (key in record) return record[key] as T
    const lower = key.toLowerCase()
    const found = Object.keys(record).find((name) => name.toLowerCase() === lower)
    return found === undefined ? undefined : (record[found] as T)
}

type Envelope = {
    success?: boolean
    errorCode?: string
    descriptionErrorCode?: string
    errors?: unknown
    data?: unknown
    createInvoiceResult?: unknown
    publishInvoiceResult?: unknown
}

function envelope(raw: unknown): Envelope {
    const text = (value: unknown) => (value == null || value === '' ? undefined : String(value))
    return {
        success: pick<boolean>(raw, 'success'),
        errorCode: text(pick(raw, 'errorCode')),
        descriptionErrorCode: text(pick(raw, 'descriptionErrorCode')),
        errors: pick(raw, 'errors'),
        data: pick(raw, 'data'),
        createInvoiceResult: pick(raw, 'createInvoiceResult'),
        publishInvoiceResult: pick(raw, 'publishInvoiceResult'),
    }
}

/** Mảng kết quả MISA có thể là mảng thật, chuỗi JSON của mảng, hoặc một object lẻ. */
function asList(value: unknown): unknown[] {
    const parsed = parseEmbedded<unknown>(value)
    if (Array.isArray(parsed)) return parsed
    return parsed && typeof parsed === 'object' ? [parsed] : []
}

/**
 * Nhãn thuế suất MISA chấp nhận. Mức không có sẵn đi theo dạng "KHAC:x%".
 * KCT = không chịu thuế, KKKNT = không kê khai nộp thuế, KTPVDC = không thuộc phạm vi điều
 * chỉnh của Luật thuế, KTGTT = không tính vào giá tính thuế.
 */
const MISA_VAT_RATE_NAMES: readonly string[] = ['0%', '5%', '8%', '10%']
const MISA_VAT_SPECIAL_NAMES: readonly string[] = ['KCT', 'KKKNT', 'KTPVDC', 'KTGTT']

export function vatRateName(rate: string | number | null | undefined) {
    if (rate == null || rate === '') return 'KCT'
    if (typeof rate === 'string') {
        const label = rate.trim().toUpperCase()
        if (MISA_VAT_SPECIAL_NAMES.includes(label)) return label
        if (/^KHAC:\d+(\.\d+)?%$/.test(label)) return label
    }
    const fraction = Number(rate)
    if (!Number.isFinite(fraction)) return 'KCT'
    const percent = Number((fraction * 100).toFixed(4))
    if (percent < 0 || percent > 100) {
        throw new BadRequestException({
            code: 'MISA_VAT_RATE_UNSUPPORTED',
            message: `Thuế suất ${percent}% không hợp lệ.`,
        })
    }
    const name = `${percent}%`
    return MISA_VAT_RATE_NAMES.includes(name) ? name : `KHAC:${name}`
}

/** Đơn vị tính in trên hóa đơn — trong hệ thống lưu mã (LITER), hóa đơn phải ghi chữ. */
const UOM_LABELS: Record<string, string> = { LITER: 'Lít', KG: 'Kg', UNIT: 'Cái' }

function uomLabel(uom: string) {
    return UOM_LABELS[uom.trim().toUpperCase()] ?? uom
}

function round(value: Prisma.Decimal.Value, digits: number) {
    return new Prisma.Decimal(value).toDecimalPlaces(digits, Prisma.Decimal.ROUND_HALF_UP)
}

function decimalsOf(value: Prisma.Decimal) {
    return Math.max(value.decimalPlaces(), 0)
}

/** Số chữ số thập phân tối đa mình dùng cho số lượng / đơn giá gửi MISA. */
const MAX_DIGITS = 6
/** MISA giới hạn 400 dòng một hóa đơn. */
const MAX_LINES = 400

export type MisaConfig = {
    /** Dòng cấu hình trong DB (để lưu token); null khi chạy theo biến môi trường. */
    id: string | null
    baseUrl: string
    taxCode: string
    username: string
    password: string
    clientId: string
    clientSecret: string
    templateNo: string
    serial: string
    signType: number
    paymentMethod: string
    publishMinGapMs: number
    mock: boolean
    /** Cấu hình đang lấy từ đâu — để màn cấu hình nói rõ với người dùng. */
    source: 'DATABASE' | 'ENV'
    environment: 'TEST' | 'PRODUCTION'
}

type ConfigRow = Prisma.InvoiceProviderConfigGetPayload<object>

/** Bí mật lưu DB đã mã hóa; dòng cũ còn chữ thường thì đọc thẳng. */
export function openSecret(value: string | null | undefined, label: string) {
    if (!value) return ''
    if (!value.startsWith('v1:')) return value
    const plain = decryptSecret(value)
    if (plain == null) {
        throw new ServiceUnavailableException({
            code: 'MISA_SECRET_UNREADABLE',
            message: `Không giải mã được ${label} MISA (khóa mã hóa máy chủ đã đổi). Vào Cấu hình xuất hóa đơn nhập lại.`,
        })
    }
    return plain
}

export function sealSecret(value: string) {
    return value ? encryptSecret(value) : ''
}

/**
 * MISA meInvoice — cổng API mới (developer.misa.vn), theo tài liệu docs/meinvoice.docx:
 * - `POST /invoice/token` với header ClientID + ClientSecret → token JWT sống 14 ngày.
 *   Lấy token giới hạn 10 lần/60 giây, nên token được lưu (DB, đã mã hóa) và tái dùng,
 *   gần hết hạn thì gọi `/invoice/token/refresh`. Tài khoản bật xác thực 2 bước thì phải
 *   nhập OTP một lần trên màn cấu hình (`/invoice/2fa`).
 * - Mọi lệnh khác mang header `ClientID` + `Authorization: Bearer`.
 * - Phát hành `POST /invoice/publishing`, tuần tự theo từng ký hiệu.
 *
 * Chế độ giả lập (cờ mock) không gọi ra ngoài và không bao giờ giả vờ đã có hóa đơn thật.
 */
@Injectable()
export class MisaClientService {
    private readonly logger = new Logger(MisaClientService.name)
    /** Token nhớ tạm trong tiến trình, theo bộ thông tin đăng nhập. */
    private readonly tokens = new Map<string, { value: string; expiresAt: number }>()
    /** Cấu hình đọc từ DB, nhớ tạm để không truy vấn lại ở mỗi dòng hóa đơn. */
    private cachedConfig: { value: MisaConfig; at: number } | null = null
    private static readonly CONFIG_TTL_MS = 30_000

    /** Mock-mode ledger so a "did this already publish?" query behaves like the real thing. */
    private readonly mockPublished = new Map<string, MisaStatusResult>()
    private lastPublishAt = 0

    constructor(private readonly prisma: PrismaService, @Optional() private readonly serial?: RedisSerialExecutor) {}

    private rowToConfig(row: ConfigRow): MisaConfig {
        return {
            id: row.id,
            baseUrl: row.baseUrl.replace(/\/+$/, ''),
            taxCode: row.taxCode,
            username: row.username,
            password: openSecret(row.password, 'mật khẩu'),
            clientId: row.clientId,
            clientSecret: openSecret(row.clientSecret, 'ClientSecret'),
            templateNo: row.templateNo,
            serial: row.serial,
            signType: row.signType,
            paymentMethod: row.paymentMethod,
            publishMinGapMs: row.publishMinGapMs,
            // Lưu trong DB thì chỉ giả lập khi bật cờ. Thiếu thông tin KHÔNG tự chuyển sang giả
            // lập nữa — trước đây thiếu AppID là âm thầm "phát hành giả", kể cả ở môi trường thật.
            mock: row.mock,
            source: 'DATABASE',
            environment: row.environment,
        }
    }

    /**
     * Cấu hình đang dùng: dòng active trong InvoiceProviderConfig; chưa có dòng nào thì lùi về
     * biến môi trường (chỉ để máy dev chạy được — thiếu ClientID thì giả lập).
     */
    async config(forceRefresh = false): Promise<MisaConfig> {
        const now = Date.now()
        if (!forceRefresh && this.cachedConfig && now - this.cachedConfig.at < MisaClientService.CONFIG_TTL_MS) {
            return this.cachedConfig.value
        }

        const row = await this.prisma.invoiceProviderConfig.findFirst({ where: { active: true } })
        const value: MisaConfig = row
            ? this.rowToConfig(row)
            : {
                  id: null,
                  baseUrl: (process.env.MISA_BASE_URL ?? '').replace(/\/+$/, ''),
                  taxCode: process.env.MISA_TAX_CODE ?? '',
                  username: process.env.MISA_USERNAME ?? '',
                  password: process.env.MISA_PASSWORD ?? '',
                  clientId: process.env.MISA_CLIENT_ID ?? '',
                  clientSecret: process.env.MISA_CLIENT_SECRET ?? '',
                  templateNo: process.env.MISA_TEMPLATE_NO ?? '1',
                  serial: process.env.MISA_SERIAL ?? 'C25MOCK',
                  signType: Number(process.env.MISA_SIGN_TYPE ?? 2),
                  paymentMethod: process.env.MISA_PAYMENT_METHOD ?? 'TM/CK',
                  publishMinGapMs: Number(process.env.MISA_PUBLISH_MIN_GAP_MS ?? 3000),
                  mock:
                      process.env.MISA_MOCK === '1' ||
                      !process.env.MISA_BASE_URL ||
                      !process.env.MISA_CLIENT_ID,
                  source: 'ENV',
                  // Cổng mới dùng chung địa chỉ cho cả hai môi trường nên phải khai rõ.
                  environment: process.env.MISA_ENVIRONMENT === 'PRODUCTION' ? 'PRODUCTION' : 'TEST',
              }

        this.cachedConfig = { value, at: now }
        return value
    }

    /** Cấu hình của MỘT môi trường (dùng cho màn cấu hình: kiểm tra kết nối, lấy ký hiệu). */
    async configFor(environment: InvoiceEnvironment): Promise<MisaConfig> {
        const row = await this.prisma.invoiceProviderConfig.findUnique({ where: { environment } })
        if (!row) {
            throw new BadRequestException({
                code: 'MISA_CONFIG_NOT_FOUND',
                message: 'Môi trường này chưa được cấu hình. Nhập và lưu trước.',
            })
        }
        return this.rowToConfig(row)
    }

    /** Gọi ngay sau khi lưu cấu hình để lần dùng kế tiếp đọc lại từ DB. */
    invalidateConfigCache() {
        this.cachedConfig = null
        this.tokens.clear()
    }

    /** Secrets must never reach the issuance log. */
    maskPayload(payload: unknown): unknown {
        if (!payload || typeof payload !== 'object') return payload
        const masked: Record<string, unknown> = { ...(payload as Record<string, unknown>) }
        for (const key of Object.keys(masked)) {
            if (/password|secret|token|appid|clientid|api_?key/i.test(key)) masked[key] = '***'
        }
        return masked
    }

    /** Không gọi mù ra ngoài với cấu hình thiếu hay hình thức ký cổng mới không nhận. */
    private assertReady(cfg: MisaConfig) {
        const missing = [
            !cfg.baseUrl && 'địa chỉ API',
            !cfg.clientId && 'ClientID',
            !cfg.clientSecret && 'ClientSecret',
            !cfg.taxCode && 'mã số thuế',
            !cfg.username && 'tài khoản',
            !cfg.password && 'mật khẩu',
        ].filter(Boolean)
        if (missing.length) {
            throw new BadRequestException({
                code: 'MISA_CONFIG_INCOMPLETE',
                message: `Cấu hình MISA còn thiếu: ${missing.join(', ')}. Vào Cấu hình xuất hóa đơn để nhập.`,
            })
        }
        if (!(MISA_SIGN_TYPES as readonly number[]).includes(cfg.signType)) {
            throw new BadRequestException({
                code: 'MISA_SIGN_TYPE_UNSUPPORTED',
                message: 'Cổng MISA mới chỉ nhận hình thức ký 2 (MISA ký bằng HSM) hoặc 5 (máy tính tiền). Sửa trong Cấu hình xuất hóa đơn.',
            })
        }
    }

    /**
     * MISA answers HTML from maintenance.misa.vn (HTTP 503) while the service is down.
     * Treat that as a transient outage rather than letting a JSON parse error surface.
     */
    private assertNotMaintenance(status: number, bodyText: string) {
        if (status === 503 || bodyText.trimStart().startsWith('<')) {
            throw new ServiceUnavailableException({
                code: 'MISA_UNAVAILABLE',
                message: 'Hệ thống MISA đang bảo trì hoặc không phản hồi, vui lòng thử lại sau.',
                httpStatus: status,
            })
        }
    }

    private async postJson(url: string, headers: Record<string, string>, body: unknown) {
        const response = await fetch(url, {
            signal: AbortSignal.timeout(60_000),
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
        })
        const text = await response.text()
        this.assertNotMaintenance(response.status, text)
        let raw: unknown = null
        try {
            raw = JSON.parse(text)
        } catch {
            raw = { rawText: text.slice(0, 500) }
        }
        return { status: response.status, ok: response.ok, raw }
    }

    private tokenKey(cfg: MisaConfig) {
        return createHash('sha256').update([cfg.baseUrl, cfg.clientId, cfg.taxCode, cfg.username].join('|')).digest('hex')
    }

    private jwtExpiry(jwt: string) {
        const fallback = Date.now() + Number(process.env.MISA_TOKEN_TTL_SECONDS ?? 13 * 24 * 60 * 60) * 1000
        try {
            const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64').toString()) as { exp?: number }
            return claims.exp ? claims.exp * 1000 : fallback
        } catch {
            return fallback
        }
    }

    private looksLikeJwt(value: unknown): value is string {
        return typeof value === 'string' && value.split('.').length === 3
    }

    /** Lưu token vào tiến trình và DB (mã hóa) để các tiến trình khác / lần khởi động sau dùng lại. */
    private async storeToken(cfg: MisaConfig, value: string) {
        const expiresAt = this.jwtExpiry(value)
        this.tokens.set(this.tokenKey(cfg), { value, expiresAt })
        if (cfg.id) {
            await this.prisma.invoiceProviderConfig.update({
                where: { id: cfg.id },
                data: { accessToken: encryptSecret(value), accessTokenExpiresAt: new Date(expiresAt) },
            })
        }
        return { value, expiresAt }
    }

    private async forgetToken(cfg: MisaConfig) {
        this.tokens.delete(this.tokenKey(cfg))
        if (cfg.id) {
            await this.prisma.invoiceProviderConfig.update({
                where: { id: cfg.id },
                data: { accessToken: null, accessTokenExpiresAt: null },
            })
        }
    }

    private async loadStoredToken(cfg: MisaConfig) {
        const cached = this.tokens.get(this.tokenKey(cfg))
        if (cached) return cached
        if (!cfg.id) return null
        const row = await this.prisma.invoiceProviderConfig.findUnique({
            where: { id: cfg.id },
            select: { accessToken: true, accessTokenExpiresAt: true },
        })
        const value = row?.accessToken ? decryptSecret(row.accessToken) : null
        if (!value || !row?.accessTokenExpiresAt) return null
        const token = { value, expiresAt: row.accessTokenExpiresAt.getTime() }
        this.tokens.set(this.tokenKey(cfg), token)
        return token
    }

    /** `POST /invoice/token/refresh` nhận token cũ làm body (chuỗi JSON). Hỏng thì trả null. */
    private async refreshToken(cfg: MisaConfig, current: string) {
        try {
            const { ok, raw } = await this.postJson(`${cfg.baseUrl}/invoice/token/refresh`, { ClientID: cfg.clientId }, current)
            const body = envelope(raw)
            if (!ok || body.success === false || !this.looksLikeJwt(body.data)) return null
            return this.storeToken(cfg, body.data)
        } catch (error) {
            this.logger.warn(`Làm mới token MISA thất bại: ${error instanceof Error ? error.message : error}`)
            return null
        }
    }

    /**
     * `POST /invoice/token`. Tài khoản bật xác thực 2 bước thì MISA trả UserID thay cho token —
     * khi đó trả `{ otpUserId }` để màn cấu hình hỏi mã OTP.
     */
    private async requestToken(cfg: MisaConfig): Promise<{ value: string; expiresAt: number } | { otpUserId: string }> {
        const { status, ok, raw } = await this.postJson(
            `${cfg.baseUrl}/invoice/token`,
            { ClientID: cfg.clientId, ClientSecret: cfg.clientSecret },
            { taxcode: cfg.taxCode, username: cfg.username, password: cfg.password },
        )
        const body = envelope(raw)
        if (ok && body.success !== false && this.looksLikeJwt(body.data)) {
            return this.storeToken(cfg, body.data)
        }
        const data = parseEmbedded<unknown>(body.data)
        const otpUserId = pick<string>(data, 'UserID') ?? pick<string>(data, 'userId')
        if (ok && otpUserId) return { otpUserId: String(otpUserId) }
        throw new ServiceUnavailableException({
            code: status === 429 ? 'TooManyRequests' : 'MISA_AUTH_FAILED',
            message:
                status === 429
                    ? 'Đã gọi lấy token MISA quá 10 lần trong một phút. Đợi một phút rồi thử lại.'
                    : `Không đăng nhập được MISA (HTTP ${status}${body.errorCode ? `, mã ${body.errorCode}` : ''}${body.descriptionErrorCode ? `: ${body.descriptionErrorCode}` : ''}). Kiểm tra ClientID, ClientSecret, mã số thuế, tài khoản và mật khẩu.`,
        })
    }

    /** Token dùng được ngay; hết hạn thì làm mới, không được nữa thì đăng nhập lại. */
    private async authenticate(cfg: MisaConfig): Promise<string> {
        const stored = await this.loadStoredToken(cfg)
        const now = Date.now()
        if (stored && stored.expiresAt > now + 2 * 24 * 60 * 60_000) return stored.value
        if (stored && stored.expiresAt > now + 60_000) {
            const refreshed = await this.refreshToken(cfg, stored.value)
            return (refreshed ?? stored).value
        }
        if (stored) {
            const refreshed = await this.refreshToken(cfg, stored.value)
            if (refreshed) return refreshed.value
        }
        const fresh = await this.requestToken(cfg)
        if ('otpUserId' in fresh) {
            throw new ServiceUnavailableException({
                code: 'MISA_OTP_REQUIRED',
                message: 'Tài khoản MISA bật xác thực 2 bước. Vào Cấu hình xuất hóa đơn, bấm Kiểm tra kết nối và nhập mã OTP.',
            })
        }
        return fresh.value
    }

    /**
     * Một lệnh tới MISA. Token bị thu hồi (401) thì đăng nhập lại một lần; bị giới hạn tần
     * suất (429) thì đợi rồi thử lại tối đa hai lần — 429 là cổng chặn trước khi xử lý.
     */
    private async call(
        cfg: MisaConfig,
        path: string,
        payload: unknown,
        options: { method?: 'GET' | 'POST' } = {},
    ): Promise<{ httpStatus: number; ok: boolean; raw: unknown }> {
        const method = options.method ?? 'POST'
        let reauthenticated = false
        for (let attempt = 0; ; attempt++) {
            const token = await this.authenticate(cfg)
            const response = await fetch(`${cfg.baseUrl}${path}`, {
                signal: AbortSignal.timeout(60_000),
                method,
                headers: {
                    'Content-Type': 'application/json',
                    ClientID: cfg.clientId,
                    Authorization: `Bearer ${token}`,
                },
                body: method === 'GET' ? undefined : JSON.stringify(payload),
            })
            const text = await response.text()
            if (response.status === 401 && !reauthenticated) {
                reauthenticated = true
                await this.forgetToken(cfg)
                continue
            }
            if (response.status === 429 && attempt < 2) {
                await new Promise((resolve) => setTimeout(resolve, 5_000 * (attempt + 1)))
                continue
            }
            this.assertNotMaintenance(response.status, text)
            let raw: unknown = null
            try {
                raw = JSON.parse(text)
            } catch {
                raw = { rawText: text.slice(0, 500) }
            }
            return { httpStatus: response.status, ok: response.ok, raw }
        }
    }

    /** MISA asks for a short pause between consecutive publishes on the same series. */
    private async respectPublishSpacing(cfg: MisaConfig) {
        const waitMs = this.lastPublishAt + cfg.publishMinGapMs - Date.now()
        if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
        this.lastPublishAt = Date.now()
    }

    /**
     * RefID gửi MISA. Môi trường thử nghiệm dùng CHUNG một tài khoản sandbox với mọi bên tích
     * hợp (và với máy dev lẫn máy chủ thử của mình), nên số nội bộ như HD261000001 dễ trùng
     * và bị từ chối InvoiceDuplicated. Ở TEST gắn thêm tiền tố riêng của từng cài đặt.
     */
    refIdFor(cfg: Pick<MisaConfig, 'environment'>, transactionKey: string) {
        if (cfg.environment !== 'TEST') return transactionKey
        const prefix =
            process.env.MISA_TEST_REFID_PREFIX ??
            `TP${createHash('sha256').update(process.env.DATABASE_URL || hostname()).digest('hex').slice(0, 6).toUpperCase()}-`
        return `${prefix}${transactionKey}`
    }

    /**
     * Các trường nối hóa đơn điều chỉnh / thay thế về hóa đơn gốc (InvoiceData trong tài liệu):
     *   ReferenceType 1 = thay thế, 2 = điều chỉnh; OrgInvoiceType 1 = NĐ 123;
     *   OrgInvTemplateNo / OrgInvSeries / OrgInvNo / OrgInvDate; AdjustReplaceReasonCode (bắt buộc).
     *
     * Tài liệu không có cờ tăng/giảm theo dòng, nên điều chỉnh giảm gửi số tiền âm (xem
     * buildInvoicePayload). Đã chạy được trên sandbox ngày 03/12/2026 (số 00002303–00002306), nhưng
     * PRODUCTION vẫn bị chặn ở `publish` cho tới khi kế toán xem bản in và đặt MISA_ADJUSTMENT_VERIFIED=1.
     */
    private adjustmentReferenceFields(reference?: MisaAdjustmentReference) {
        if (!reference) return {}
        const { templateNo, series } = splitInvoiceSeries(reference.originalTemplateNo, reference.originalSerial)
        return {
            ReferenceType: reference.kind === 'REPLACEMENT' ? 1 : 2,
            OrgInvoiceType: 1,
            OrgInvTemplateNo: templateNo,
            OrgInvSeries: series,
            OrgInvNo: reference.originalInvoiceNo,
            OrgInvDate: reference.originalInvoiceDate,
            InvoiceNote: reference.note,
            AdjustReplaceReasonCode: reference.reasonCode ?? DEFAULT_ADJUST_REPLACE_REASON,
        }
    }

    /**
     * Số lượng / đơn giá / tiền đã làm tròn đúng số chữ số khai trong OptionUserDefined — MISA
     * bắt buộc hai bên khớp nhau. Tiền VND làm tròn đồng TỪNG DÒNG rồi mới cộng tổng (khuyến
     * nghị của MISA). Đơn giá là giá ĐÃ TRỪ chiết khấu suy từ thành tiền, lấy ít chữ số nhất mà
     * số lượng × đơn giá vẫn ra đúng thành tiền.
     */
    private roundLines(request: MisaPublishRequest) {
        const amountDigits = request.currency === 'VND' ? 0 : 2
        const lines = request.lines.map((line) => {
            const qty = new Prisma.Decimal(line.qty)
            const net = round(line.netAmount, amountDigits)
            const tax = round(line.taxAmount, amountDigits)
            let priceDigits = MAX_DIGITS
            let unitPrice = qty.isZero() ? new Prisma.Decimal(0) : round(net.div(qty), MAX_DIGITS)
            if (!qty.isZero()) {
                for (let digits = 0; digits <= MAX_DIGITS; digits++) {
                    const candidate = round(net.div(qty), digits)
                    if (round(candidate.mul(qty), amountDigits).equals(net)) {
                        priceDigits = digits
                        unitPrice = candidate
                        break
                    }
                }
            }
            return { line, qty, net, tax, unitPrice, priceDigits, qtyDigits: Math.min(decimalsOf(qty), MAX_DIGITS) }
        })
        const qtyDigits = Math.max(0, ...lines.map((row) => row.qtyDigits))
        const priceDigits = Math.max(0, ...lines.map((row) => row.priceDigits))
        return {
            amountDigits,
            qtyDigits,
            priceDigits,
            lines: lines.map((row) => ({ ...row, qty: round(row.qty, qtyDigits), unitPrice: round(row.unitPrice, priceDigits) })),
        }
    }

    /** Dựng khối InvoiceData dùng chung cho xem trước lẫn phát hành. */
    private buildInvoicePayload(cfg: MisaConfig, request: MisaPublishRequest) {
        if (request.lines.length > MAX_LINES) {
            throw new BadRequestException({
                code: 'MISA_TOO_MANY_LINES',
                message: `MISA chỉ nhận tối đa ${MAX_LINES} dòng một hóa đơn (hóa đơn này có ${request.lines.length} dòng).`,
            })
        }
        // Hóa đơn điều chỉnh giảm: mọi số tiền đưa lên MISA mang dấu âm. Trong hệ thống vẫn
        // lưu số dương kèm chiều (DB bắt grandTotal > 0).
        const sign = request.adjustment?.direction === 'DECREASE' ? -1 : 1
        const rounded = this.roundLines(request)
        const signed = (value: Prisma.Decimal) => sign * value.toNumber()

        const netTotal = rounded.lines.reduce((sum, row) => sum.plus(row.net), new Prisma.Decimal(0))
        const taxTotal = rounded.lines.reduce((sum, row) => sum.plus(row.tax), new Prisma.Decimal(0))
        const grandTotal = netTotal.plus(taxTotal)

        const byRate = new Map<string, { net: Prisma.Decimal; tax: Prisma.Decimal }>()
        const details = rounded.lines.map((row) => {
            const rateName = row.line.taxRateName ?? vatRateName(row.line.taxRate)
            const sums = byRate.get(rateName) ?? { net: new Prisma.Decimal(0), tax: new Prisma.Decimal(0) }
            byRate.set(rateName, { net: sums.net.plus(row.net), tax: sums.tax.plus(row.tax) })
            return {
                ItemType: 1,
                LineNumber: row.line.lineNo,
                SortOrder: row.line.lineNo,
                ItemCode: row.line.itemCode ?? '',
                ItemName: row.line.description,
                UnitName: uomLabel(row.line.uom),
                // Số lượng giữ dương; dấu của điều chỉnh giảm nằm ở tiền và đơn giá.
                Quantity: row.qty.toNumber(),
                UnitPrice: signed(row.unitPrice),
                AmountOC: signed(row.net),
                Amount: signed(row.net),
                // Hóa đơn KHÔNG thể hiện chiết khấu: đơn giá đã là giá sau chiết khấu.
                DiscountRate: 0,
                DiscountAmountOC: 0,
                DiscountAmount: 0,
                AmountWithoutVATOC: signed(row.net),
                AmountWithoutVAT: signed(row.net),
                VATRateName: rateName,
                VATAmountOC: signed(row.tax),
                VATAmount: signed(row.tax),
            }
        })

        return {
            ...this.adjustmentReferenceFields(request.adjustment),
            RefID: this.refIdFor(cfg, request.transactionId),
            InvSeries: seriesForDate(cfg.serial, request.invoiceDate),
            InvTemplateNo: cfg.templateNo,
            // Ngày trần "YYYY-MM-DD"; MISA tự đổi ký hiệu theo năm của ngày này.
            InvDate: request.invoiceDate,
            CurrencyCode: request.currency,
            ExchangeRate: 1,
            PaymentMethodName: cfg.paymentMethod,
            IsInvoiceSummary: false,
            IsSendEmail: false,
            BuyerCode: request.buyerCode ?? '',
            BuyerLegalName: request.buyerName,
            BuyerTaxCode: request.buyerTaxCode ?? '',
            BuyerAddress: request.buyerAddress ?? '',
            // MISA chỉ nhận MỘT email ở trường này.
            BuyerEmail: (request.buyerEmail ?? '').split(/[;,\s]+/).filter(Boolean)[0] ?? '',
            TotalSaleAmountOC: signed(netTotal),
            TotalSaleAmount: signed(netTotal),
            TotalDiscountAmountOC: 0,
            TotalDiscountAmount: 0,
            TotalAmountWithoutVATOC: signed(netTotal),
            TotalAmountWithoutVAT: signed(netTotal),
            TotalVATAmountOC: signed(taxTotal),
            TotalVATAmount: signed(taxTotal),
            TotalAmountOC: signed(grandTotal),
            TotalAmount: signed(grandTotal),
            // MISA in nguyên văn dòng chữ này lên hóa đơn, nên mình phải tự dựng.
            TotalAmountInWords: amountInWords(grandTotal.toString()),
            OptionUserDefined: {
                MainCurrency: 'VND',
                QuantityDecimalDigits: String(rounded.qtyDigits),
                UnitPriceOCDecimalDigits: String(rounded.priceDigits),
                UnitPriceDecimalDigits: String(rounded.priceDigits),
                AmountOCDecimalDigits: String(rounded.amountDigits),
                AmountDecimalDigits: String(rounded.amountDigits),
                CoefficientDecimalDigits: '2',
                ExchangRateDecimalDigits: '0',
            },
            OriginalInvoiceDetail: details,
            // Tổng hợp theo thuế suất — bắt buộc với hóa đơn GTGT.
            TaxRateInfo: [...byRate.entries()].map(([rateName, sums]) => ({
                VATRateName: rateName,
                AmountWithoutVATOC: signed(sums.net),
                VATAmountOC: signed(sums.tax),
            })),
        }
    }

    private fingerprint(cfg: MisaConfig) {
        return createHash('sha256').update(JSON.stringify([cfg.environment, cfg.baseUrl, cfg.clientId, cfg.taxCode, cfg.username, cfg.templateNo, cfg.serial, cfg.signType, cfg.mock])).digest('hex')
    }

    async publicationContext() {
        const cfg = await this.config(true)
        return { misaEnvironment: cfg.environment, misaMock: cfg.mock, misaProviderKey: this.fingerprint(cfg) }
    }

    async providerFingerprint() { return (await this.publicationContext()).misaProviderKey }

    async publish(request: MisaPublishRequest): Promise<MisaPublishResult> {
        const cfg = await this.config(!!request.expectedProviderFingerprint)
        if (request.expectedProviderFingerprint && this.fingerprint(cfg) !== request.expectedProviderFingerprint) {
            return { ok: false, errorCode: 'MISA_PROVIDER_CHANGED', errorMessage: 'Môi trường/tài khoản/ký hiệu MISA đã đổi sau khi tạo đợt. Chưa gửi hóa đơn này.', transactionId: request.transactionId }
        }
        if (cfg.mock) {
            const result: MisaStatusResult = {
                published: true,
                invoiceNo: `MOCK-${request.transactionId}`,
                templateNo: cfg.templateNo,
                serial: cfg.serial,
            }
            this.mockPublished.set(request.transactionId, result)
            this.logger.debug(`MISA mock publish ${request.transactionId}`)
            return {
                ok: true,
                invoiceNo: result.invoiceNo,
                templateNo: result.templateNo,
                serial: result.serial,
                transactionId: request.transactionId,
                raw: { mock: true },
            }
        }
        this.assertReady(cfg)

        if (
            request.adjustment &&
            cfg.environment === 'PRODUCTION' &&
            process.env.MISA_ADJUSTMENT_VERIFIED !== '1'
        ) {
            // Không đoán mò trên hóa đơn thật: hình dạng payload điều chỉnh phải được thử
            // trên môi trường TEST trước (xem adjustmentReferenceFields).
            return {
                ok: false,
                errorCode: 'MISA_ADJUSTMENT_NOT_VERIFIED',
                errorMessage:
                    'Phát hành hóa đơn điều chỉnh / thay thế qua MISA chưa được kiểm chứng. Thử trên môi trường TEST rồi đặt MISA_ADJUSTMENT_VERIFIED=1, hoặc lập trực tiếp trên meInvoice.',
                transactionId: request.transactionId,
            }
        }

        const payload = this.buildInvoicePayload(cfg, request)
        const send = async () => {
            const response = await this.call(cfg, '/invoice/publishing', {
                SignType: cfg.signType,
                InvoiceData: [payload],
                PublishInvoiceData: null,
            })
            const result = this.readInvoiceResult(cfg, response, request.transactionId, 'publish')
            return this.settleUncertain(result, request.transactionId, this.fingerprint(cfg))
        }
        if (this.serial) {
            const key = createHash('sha256').update(`${cfg.baseUrl}|${cfg.taxCode}|${cfg.templateNo}|${cfg.serial}`).digest('hex')
            return this.serial.run(`misa:${key}`, cfg.publishMinGapMs, send)
        }
        await this.respectPublishSpacing(cfg)
        return send()
    }

    /**
     * Phát hành chưa có kết luận rõ — MISA đang xử lý (chưa trả số), hoặc báo RefID đã có
     * (lần gửi trước đã tới nơi). Hỏi lại trạng thái theo RefID tối đa 3 lần, cách 4 giây,
     * như tài liệu khuyến nghị. Đã ra thì ghi nhận; còn đang xử lý thì báo để Thử lại sau.
     */
    private async settleUncertain(result: MisaPublishResult, transactionKey: string, expectedProvider?: string): Promise<MisaPublishResult> {
        const uncertain = ['MISA_NO_INVOICE_NUMBER', 'MISA_NOT_PUBLISHED', 'InvoiceDuplicated', 'DuplicateInvoiceRefID', 'HasReplacementInvoice']
        if (result.ok || !result.errorCode || !uncertain.includes(result.errorCode)) return result
        let processing = false
        for (let attempt = 0; attempt < 3; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, Number(process.env.MISA_STATUS_POLL_MS ?? 4000)))
            const status = await this.getStatus(transactionKey, expectedProvider).catch(() => null)
            if (status?.published) {
                return {
                    ok: true,
                    invoiceNo: status.invoiceNo,
                    misaTransactionId: status.misaTransactionId,
                    templateNo: status.templateNo,
                    serial: status.serial,
                    transactionId: transactionKey,
                    httpStatus: result.httpStatus,
                    raw: { publish: result.raw, status: status.raw },
                }
            }
            processing = !!status?.processing
            if (!processing && result.errorCode !== 'MISA_NO_INVOICE_NUMBER') break
        }
        if (processing) {
            return {
                ...result,
                errorCode: 'MISA_STILL_PROCESSING',
                errorMessage: 'MISA đang xử lý hóa đơn, chưa trả số. Đợi một lát rồi bấm Thử lại — hệ thống sẽ hỏi MISA trước, không phát hành trùng.',
            }
        }
        return result
    }

    /**
     * Bóc kết quả phát hành. Vỏ ngoài có thể `success` trong khi từng hóa đơn bên trong lại
     * hỏng, nên phải soi cả hai khối kết quả. Thứ tự theo tài liệu: success → errorCode →
     * publishInvoiceResult[i].ErrorCode.
     */
    private readInvoiceResult(
        cfg: Pick<MisaConfig, 'templateNo' | 'serial'>,
        response: { httpStatus?: number; ok: boolean; raw: unknown },
        transactionId: string,
        kind: 'draft' | 'publish',
    ): MisaPublishResult {
        const { httpStatus, ok, raw } = response
        const body = envelope(raw)
        const rejectMessage = kind === 'draft' ? 'MISA từ chối lập hóa đơn nháp.' : 'MISA từ chối phát hành hóa đơn.'

        const created = asList(body.createInvoiceResult)[0]
        const published = asList(body.publishInvoiceResult)[0]
        const itemError = (item: unknown) => {
            const code = pick<string>(item, 'ErrorCode')
            return item && (pick(item, 'Success') === false || Boolean(code)) ? item : undefined
        }

        if (!ok || body.success === false || body.errorCode) {
            // Có khi lỗi thật nằm trong từng dòng chứ không ở vỏ ngoài.
            const failedItem = itemError(published) ?? itemError(created)
            const code = (failedItem && pick<string>(failedItem, 'ErrorCode')) || body.errorCode || `HTTP_${httpStatus}`
            const message = (failedItem && pick<string>(failedItem, 'DescriptionErrorCode')) || body.descriptionErrorCode
            return { ok: false, errorCode: code, errorMessage: describeError(code, message, rejectMessage), httpStatus, raw }
        }

        const failed = itemError(created) ?? itemError(published)
        if (failed) {
            const code = pick<string>(failed, 'ErrorCode') || 'MISA_INVOICE_REJECTED'
            return {
                ok: false,
                errorCode: code,
                errorMessage: describeError(code, pick<string>(failed, 'DescriptionErrorCode'), rejectMessage),
                httpStatus,
                raw,
            }
        }

        // Lệnh phát hành mà không có publishInvoiceResult nghĩa là MISA chưa phát hành —
        // không được ghi ISSUED và mở công nợ cho hóa đơn chưa hề ra.
        if (kind === 'publish' && !published) {
            return {
                ok: false,
                errorCode: 'MISA_NOT_PUBLISHED',
                errorMessage: 'MISA chưa phát hành hóa đơn (không có kết quả phát hành). Kiểm tra mẫu số, ký hiệu và hình thức ký.',
                httpStatus,
                raw,
            }
        }

        if (kind === 'publish' && !pick(published, 'InvNo')) {
            return {
                ok: false,
                errorCode: 'MISA_NO_INVOICE_NUMBER',
                errorMessage: 'MISA chưa trả số hóa đơn — hóa đơn chưa được phát hành.',
                httpStatus,
                raw,
            }
        }

        const result = published ?? created
        return {
            ok: true,
            invoiceNo: pick<string>(result, 'InvNo'),
            misaTransactionId: pick<string>(result, 'TransactionID') || undefined,
            templateNo: pick<string>(result, 'InvTemplateNo') ?? cfg.templateNo,
            serial: pick<string>(result, 'InvSeries') ?? cfg.serial,
            transactionId,
            httpStatus,
            raw,
        }
    }

    /**
     * Hỏi MISA một RefID đã ra hóa đơn chưa. Lần thử lại BẮT BUỘC gọi hàm này trước khi phát
     * hành lại, không thì tiến trình chết sau khi phát hành thành công sẽ gây phát hành trùng.
     *
     * `POST /invoice/status?inputType=2` nhận MẢNG RefID; `invoiceWithCode` phải khớp loại ký
     * hiệu, sai là MISA trả mảng rỗng. StatusCode: 1 = xong, 0 = đang xử lý, -1 = lỗi.
     */
    async getStatus(transactionKey: string, expectedProvider?: string): Promise<MisaStatusResult> {
        const cfg = await this.config(!!expectedProvider)
        if (expectedProvider && this.fingerprint(cfg) !== expectedProvider) {
            throw new BadRequestException('Cấu hình MISA đã thay đổi. Chưa tra cứu hoặc gửi lại hóa đơn.')
        }
        if (cfg.mock) {
            return this.mockPublished.get(transactionKey) ?? { published: false }
        }
        this.assertReady(cfg)
        const kind = seriesKind(cfg.templateNo, cfg.serial)
        const { ok, raw } = await this.call(
            cfg,
            `/invoice/status?inputType=2&invoiceWithCode=${kind.withCode}&invoiceCalcu=${kind.cashRegister}`,
            [this.refIdFor(cfg, transactionKey)],
        )
        const body = envelope(raw)
        const data = parseEmbedded<unknown>(body.data)
        const unavailable = () => new ServiceUnavailableException('Chưa xác minh được trạng thái hóa đơn trên MISA. Không gửi lại, hãy kiểm tra trên meInvoice.')
        if (!ok || body.success !== true || body.errorCode || !data || typeof data !== 'object') throw unavailable()
        if (Array.isArray(data) && data.length === 0) return { published: false, raw }
        const records = asList(data)
        const record = records[0]
        const ref = pick<string>(record, 'RefID')
        if (records.length !== 1 || !record || (ref != null && ref !== this.refIdFor(cfg, transactionKey))) throw unavailable()
        const statusCode = pick<number | string>(record, 'StatusCode')
        const code = statusCode == null ? null : Number(statusCode)
        const invoiceNo = pick<string>(record, 'InvNo')
        const deleted = pick<boolean>(record, 'IsDelete') === true
        if (deleted || pick(record, 'ErrorCode') || (code !== 0 && code !== -1 && !((code === 1 || code === null) && invoiceNo))) {
            throw unavailable()
        }
        return {
            published: !!invoiceNo && !deleted && (code == null || code === 1),
            processing: code === 0,
            invoiceNo: invoiceNo || undefined,
            misaTransactionId: pick<string>(record, 'TransactionID') || undefined,
            templateNo: pick<string>(record, 'InvTemplateNo') ?? pick<string>(record, 'InvTempl'),
            serial: pick<string>(record, 'InvSeries'),
            raw,
        }
    }

    private assertMisaUrl(value: unknown, message: string) {
        let url: URL
        try {
            url = new URL(String(value))
        } catch {
            throw new BadRequestException(message)
        }
        if (url.protocol !== 'https:' || !(url.hostname === 'meinvoice.vn' || url.hostname.endsWith('.meinvoice.vn') || url.hostname.endsWith('.misa.vn'))) {
            throw new BadRequestException(message)
        }
        return url.href
    }

    /**
     * Xem trước theo đúng mẫu MISA (`POST /invoice/unpublishview`) — chỉ dựng bản xem, không
     * lập, không ký, không phát hành. Link sống 5 phút.
     */
    async previewUrl(request: MisaPublishRequest): Promise<{ url: string; expiresInSeconds: number }> {
        const cfg = await this.config(true)
        if (cfg.mock) throw new BadRequestException({ code: 'MISA_PREVIEW_UNAVAILABLE', message: 'Đang dùng chế độ giả lập. Cần kết nối MISA thật để xem trước theo mẫu MISA.' })
        this.assertReady(cfg)
        const { ok, raw } = await this.call(cfg, '/invoice/unpublishview', this.buildInvoicePayload(cfg, request))
        const body = envelope(raw)
        if (!ok || body.success !== true || typeof body.data !== 'string') {
            throw new BadRequestException({
                code: 'MISA_PREVIEW_FAILED',
                message: describeError(body.errorCode, body.descriptionErrorCode, 'MISA chưa tạo được bản xem trước. Kiểm tra mẫu hóa đơn hoặc thử lại.'),
                errorCode: body.errorCode,
            })
        }
        return { url: this.assertMisaUrl(body.data, 'MISA trả đường dẫn xem trước không hợp lệ.'), expiresInSeconds: 300 }
    }

    /**
     * Link xem hóa đơn đã phát hành (`POST /invoice/publishview`), theo TransactionID do MISA
     * cấp. Kết quả là mảng `[{ TransactionID, Link }]`; link có hạn nên lấy lại mỗi lần bấm.
     */
    async viewUrl(misaTransactionId: string): Promise<string | null> {
        const cfg = await this.config()
        if (cfg.mock) {
            this.logger.debug(`MISA mock view ${misaTransactionId}`)
            return null
        }
        this.assertReady(cfg)
        const { ok, raw } = await this.call(cfg, '/invoice/publishview', [misaTransactionId])
        const body = envelope(raw)
        if (!ok || body.success === false) return null
        const link =
            typeof body.data === 'string' && body.data.startsWith('http')
                ? body.data
                : pick<string>(asList(body.data)[0], 'Link')
        if (!link) return null
        return this.assertMisaUrl(link, 'MISA trả đường dẫn xem hóa đơn không hợp lệ.')
    }

    /** Tải file hóa đơn đã phát hành (`POST /invoice/Download`): PDF có chữ ký số hoặc XML. */
    async download(misaTransactionId: string, type: 'Pdf' | 'Xml'): Promise<{ fileName: string; mimeType: string; content: Buffer } | null> {
        const cfg = await this.config()
        if (cfg.mock) return null
        this.assertReady(cfg)
        const kind = seriesKind(cfg.templateNo, cfg.serial)
        const { ok, raw } = await this.call(
            cfg,
            `/invoice/Download?downloadDataType=${type}&invoiceWithCode=${kind.withCode}&invoiceCalcu=${kind.cashRegister}`,
            [misaTransactionId],
        )
        const body = envelope(raw)
        const file = asList(body.data)[0]
        const data = pick<string>(file, 'FileData') ?? pick<string>(file, 'Data')
        if (!ok || body.success === false || !data) return null
        // Thực tế trên sandbox: PDF trả base64, còn XML trả thẳng nội dung "<HDon>…" ở trường Data.
        const isText = data.trimStart().startsWith('<')
        return {
            fileName: pick<string>(file, 'FileName') || `${misaTransactionId}.${type.toLowerCase()}`,
            mimeType: pick<string>(file, 'MimeType') || (type === 'Pdf' ? 'application/pdf' : 'application/xml'),
            content: isText ? Buffer.from(data, 'utf8') : Buffer.from(data, 'base64'),
        }
    }

    /** Danh sách mẫu / ký hiệu đã đăng ký của một năm (`GET /invoice/templates`). */
    async templates(cfg: MisaConfig, year: number): Promise<MisaTemplate[]> {
        this.assertReady(cfg)
        const result: MisaTemplate[] = []
        for (const invoiceWithCode of [true, false]) {
            const { ok, raw } = await this.call(
                cfg,
                `/invoice/templates?invoiceWithCode=${invoiceWithCode}&ticket=false&year=${year}`,
                undefined,
                { method: 'GET' },
            )
            const body = envelope(raw)
            if (!ok || body.success === false) {
                throw new BadRequestException({
                    code: 'MISA_TEMPLATES_FAILED',
                    message: describeError(body.errorCode, body.descriptionErrorCode, 'Không lấy được danh sách ký hiệu từ MISA.'),
                })
            }
            for (const item of asList(body.data)) {
                const invSeries = pick<string>(item, 'InvSeries')
                if (!invSeries) continue
                result.push({
                    invSeries,
                    templateNo: pick<string>(item, 'InvTemplateNo') ?? null,
                    name: pick<string>(item, 'TemplateName') ?? pick<string>(item, 'InvoiceTemplateName') ?? null,
                    invoiceWithCode,
                    isInvoiceSummary: pick<boolean>(item, 'IsInvoiceSummary') === true || pick<boolean>(item, 'IsSendSummary') === true,
                    inactive: pick<boolean>(item, 'Inactive') === true,
                })
            }
        }
        return result
    }

    /**
     * Kiểm tra kết nối của một môi trường: đăng nhập (lấy token mới) rồi lấy ký hiệu năm nay.
     * Không lập, không phát hành gì. Tài khoản bật 2 bước thì trả UserID để hỏi OTP.
     */
    async testConnection(environment: InvoiceEnvironment, year: number): Promise<MisaConnectionResult> {
        const cfg = await this.configFor(environment)
        this.assertReady(cfg)
        await this.forgetToken(cfg)
        const token = await this.requestToken(cfg)
        if ('otpUserId' in token) {
            return {
                ok: false,
                requiresOtp: true,
                userId: token.otpUserId,
                message: 'Tài khoản bật xác thực 2 bước. Nhập mã OTP MISA vừa gửi.',
            }
        }
        const templates = await this.templates(cfg, year)
        return { ok: true, tokenExpiresAt: new Date(token.expiresAt).toISOString(), templates, year, serialCheck: this.serialCheck(cfg, templates, year) }
    }

    /** Ký hiệu cấu hình sai (VD còn ký hiệu của tài khoản khác) thì phát hành chắc chắn bị từ chối — báo ngay lúc kiểm tra. */
    private serialCheck(cfg: MisaConfig, templates: MisaTemplate[], year: number): MisaSerialCheck {
        const expected = seriesForDate(cfg.serial, `${year}-01-01`).toUpperCase()
        return {
            configured: cfg.serial,
            expected,
            found: templates.some((item) => !item.inactive && item.invSeries.toUpperCase() === expected),
        }
    }

    /** Bước 2 của đăng nhập (`POST /invoice/2fa`), ghi nhớ máy chủ để lần sau không hỏi lại. */
    async verifyOtp(environment: InvoiceEnvironment, userId: string, code: string, year: number): Promise<MisaConnectionResult> {
        const cfg = await this.configFor(environment)
        this.assertReady(cfg)
        const { status, ok, raw } = await this.postJson(
            `${cfg.baseUrl}/invoice/2fa`,
            { ClientID: cfg.clientId },
            { UserID: userId, DeviceID: process.env.MISA_DEVICE_ID ?? 'TPOIL-SERVER', Remember: true, Code: code },
        )
        const body = envelope(raw)
        if (!ok || body.success === false || !this.looksLikeJwt(body.data)) {
            throw new BadRequestException({
                code: 'MISA_OTP_FAILED',
                message: describeError(body.errorCode, body.descriptionErrorCode, `Mã OTP không đúng hoặc đã hết hạn (HTTP ${status}).`),
            })
        }
        const token = await this.storeToken(cfg, body.data)
        const templates = await this.templates(cfg, year)
        return { ok: true, tokenExpiresAt: new Date(token.expiresAt).toISOString(), templates, year, serialCheck: this.serialCheck(cfg, templates, year) }
    }

    /**
     * Cổng MISA mới vẫn KHÔNG có API hủy hóa đơn. Hủy chỉ được ghi nhận nội bộ và phải làm
     * tay trên meInvoice — không bao giờ báo là đã hủy ở MISA.
     */
    async cancel(transactionId: string, reason: string) {
        const cfg = await this.config()
        if (cfg.mock) {
            this.mockPublished.delete(transactionId)
            return { ok: true, manualActionRequired: false, raw: { mock: true } }
        }
        this.logger.warn(`Hủy hóa đơn ${transactionId} chỉ được ghi nhận nội bộ — cần hủy thủ công trên meInvoice.`)
        return {
            ok: true,
            manualActionRequired: true,
            raw: { skipped: 'MISA không có API hủy hóa đơn', reason },
        }
    }

    /** Stable transaction key generator for documents that need one before any DB write. */
    newTransactionKey() {
        return randomUUID()
    }
}
