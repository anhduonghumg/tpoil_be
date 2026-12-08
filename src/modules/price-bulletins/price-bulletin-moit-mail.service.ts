import { BadGatewayException, BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { PriceBulletinStatus, Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { MailService, type MailAccount } from 'src/mail/mail.service'
import { decryptSecret, encryptSecret } from 'src/common/crypto/secret-box'
import { MoitEmailSettingDto, MoitSenderDto, SendMoitEmailDto } from './dto/moit-email.dto'
import { PriceBulletinPrintService } from './price-bulletin-print.service'
import { PRICE_DOC_COMPANY } from './templates/company-profile'

export const MOIT_EMAIL_SETTING_KEY = 'price_bulletin.moit_email'
/** Hộp thư Bộ Công Thương nhận quyết định điều chỉnh giá xăng dầu. Dùng khi chưa ai cài đặt. */
export const MOIT_DEFAULT_EMAIL = 'xangdau@moit.gov.vn'

/** Hộp thư gửi riêng, lưu trong AppSetting; mật khẩu chỉ lưu bản đã mã hóa. */
type StoredSender = {
    mode: 'SYSTEM' | 'CUSTOM'
    fromEmail?: string
    fromName?: string
    host?: string
    port?: number
    secure?: boolean
    user?: string
    passwordEnc?: string
}
type StoredSetting = { to?: string[]; cc?: string[]; sender?: StoredSender }

/** Hộp thư gửi trả về màn hình: không bao giờ kèm mật khẩu, chỉ báo đã có hay chưa. */
export type MoitSenderView = Omit<StoredSender, 'passwordEnc'> & { hasPassword: boolean }
export type MoitEmailSetting = { to: string[]; cc: string[]; sender: MoitSenderView; systemFrom: string | null }

const fromHeader = (s: { fromEmail?: string; fromName?: string }) =>
    s.fromName ? `"${s.fromName.replace(/"/g, "'")}" <${s.fromEmail}>` : s.fromEmail!

/** Ngày theo giờ Việt Nam, dù máy chủ chạy UTC: ngày áp dụng lưu dạng mốc giờ, 00:00 VN = 17:00 UTC hôm trước. */
const vnDate = (date: Date, sep: string) =>
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' })
        .format(date)
        .split('/')
        .join(sep)

/** Tiêu đề thư, đúng mẫu công ty vẫn gửi Bộ: "... Gửi Quyết định điều chỉnh giá bán lẻ XD ngày 10/09/2026". */
export function moitEmailSubject(effectiveFrom: Date) {
    return `${PRICE_DOC_COMPANY.mailName} Gửi Quyết định điều chỉnh giá bán lẻ XD ngày ${vnDate(effectiveFrom, '/')}`
}

/**
 * Tên file đính kèm theo kiểu văn thư công ty: "<số QĐ>. QĐ ĐC GIÁ dd.MM.yyyy.pdf",
 * VD số "09.2026/TP" → "09.2026.TP. QĐ ĐC GIÁ 10.09.2026.pdf". Ký tự cấm trong tên file đổi thành dấu chấm.
 */
export function moitAttachmentName(decisionNo: string | null | undefined, effectiveFrom: Date) {
    const no = decisionNo?.trim().replace(/[\\/:*?"<>|]+/g, '.').replace(/\.+$/, '')
    return `${no ? `${no}. ` : ''}QĐ ĐC GIÁ ${vnDate(effectiveFrom, '.')}.pdf`
}

/** Lỗi gửi mail → câu người dùng hiểu được + nguyên văn máy chủ trả để tra / gửi kỹ thuật. */
export function explainMailError(e: any): { message: string; server: string } {
    const code = String(e?.code ?? '')
    const rc = Number(e?.responseCode) || 0
    const server = String(e?.response || e?.message || e || '').slice(0, 1000)
    let message: string
    if (code === 'EAUTH' || rc === 535 || rc === 534) {
        message = 'Hộp thư gửi đăng nhập thất bại: sai tài khoản hoặc mật khẩu (Gmail phải dùng mật khẩu ứng dụng). Vào Cài đặt kiểm tra lại hộp thư gửi.'
    } else if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ECONNREFUSED', 'ENOTFOUND'].includes(code) || /timeout|ECONNREFUSED|ENOTFOUND/i.test(server)) {
        message = 'Không kết nối được máy chủ mail (sai máy chủ / cổng / SSL, hoặc mạng máy chủ đang lỗi). Thử lại sau hoặc kiểm tra Cài đặt.'
    } else if (code === 'EENVELOPE' || rc === 550 || rc === 551 || rc === 553 || rc === 554) {
        message = 'Máy chủ mail từ chối thư: địa chỉ nhận không tồn tại, hoặc hộp thư gửi không được phép gửi bằng địa chỉ này.'
    } else if (rc === 552) {
        message = 'Thư quá dung lượng máy chủ cho phép.'
    } else if (rc >= 400 && rc < 500) {
        message = 'Máy chủ mail đang tạm từ chối (quá giới hạn gửi hoặc bận). Đợi vài phút rồi gửi lại.'
    } else {
        message = 'Gửi mail thất bại.'
    }
    return { message, server }
}

/**
 * Gửi quyết định điều chỉnh giá (bản PDF hệ thống dựng, đã có dấu) tới email Bộ Công Thương.
 * Người nhận lấy theo cài đặt; mỗi lần gửi ghi lại lúc gửi / người gửi / người nhận trên bảng giá.
 */
@Injectable()
export class PriceBulletinMoitMailService {
    private readonly logger = new Logger(PriceBulletinMoitMailService.name)

    constructor(
        private readonly prisma: PrismaService,
        private readonly print: PriceBulletinPrintService,
        private readonly mail: MailService,
    ) {}

    private async stored(): Promise<{ value: StoredSetting; updatedAt: Date | null }> {
        const row = await this.prisma.appSetting.findUnique({ where: { key: MOIT_EMAIL_SETTING_KEY } })
        return { value: (row?.value ?? {}) as StoredSetting, updatedAt: row?.updatedAt ?? null }
    }

    async getSetting(): Promise<MoitEmailSetting & { updatedAt: Date | null }> {
        const { value, updatedAt } = await this.stored()
        const to = Array.isArray(value.to) && value.to.length ? value.to : [MOIT_DEFAULT_EMAIL]
        const { passwordEnc, ...sender } = value.sender ?? { mode: 'SYSTEM' as const }
        return {
            to,
            cc: Array.isArray(value.cc) ? value.cc : [],
            sender: { ...sender, hasPassword: !!passwordEnc },
            systemFrom: this.mail.systemFrom(),
            updatedAt,
        }
    }

    /**
     * Ghép hộp thư gửi từ form với bản đã lưu: mật khẩu để trống = giữ mật khẩu cũ. Hộp thư riêng
     * bắt buộc phải có mật khẩu (mới nhập hoặc đã lưu) thì mới dùng được.
     */
    private mergeSender(dto: MoitSenderDto | undefined, prev: StoredSender | undefined): StoredSender {
        if (!dto) return prev ?? { mode: 'SYSTEM' }
        // Về mail hệ thống: giữ nguyên hộp thư riêng đã nhập để bật lại khỏi phải gõ lại.
        if (dto.mode === 'SYSTEM') return { ...(prev ?? {}), mode: 'SYSTEM' }
        const passwordEnc = dto.password ? encryptSecret(dto.password) : prev?.passwordEnc
        const next: StoredSender = {
            mode: dto.mode,
            fromEmail: dto.fromEmail?.toLowerCase(),
            fromName: dto.fromName || undefined,
            host: dto.host,
            port: dto.port,
            secure: dto.secure ?? dto.port === 465,
            user: dto.user || undefined,
            passwordEnc,
        }
        if (next.mode === 'CUSTOM' && !next.passwordEnc) {
            throw new BadRequestException('Nhập mật khẩu hộp thư gửi.')
        }
        return next
    }

    /** Tài khoản SMTP để gửi; undefined = tài khoản hệ thống. */
    private account(sender: StoredSender | undefined): MailAccount | undefined {
        if (!sender || sender.mode !== 'CUSTOM') return undefined
        const pass = decryptSecret(sender.passwordEnc)
        if (!pass) throw new BadRequestException('Không đọc được mật khẩu hộp thư gửi đã lưu — vào Cài đặt nhập lại mật khẩu.')
        return {
            host: sender.host!,
            port: sender.port!,
            secure: sender.secure ?? sender.port === 465,
            user: sender.user || sender.fromEmail!,
            pass,
            from: fromHeader(sender),
        }
    }

    /** Đăng nhập thử hộp thư gửi theo form đang nhập (mật khẩu trống = mật khẩu đã lưu). Không gửi thư. */
    async testSender(dto: MoitSenderDto) {
        const { value } = await this.stored()
        const account = this.account(this.mergeSender(dto, value.sender))
        if (!account) return { ok: true, from: this.mail.systemFrom() }
        try {
            await this.mail.verifyAccount(account)
        } catch (e: any) {
            throw new BadRequestException(`Không đăng nhập được hộp thư gửi: ${e?.response || e?.message || e}`)
        }
        return { ok: true, from: account.from }
    }

    async saveSetting(dto: MoitEmailSettingDto, actorId?: string) {
        const { value: prev } = await this.stored()
        const value: StoredSetting = {
            to: dto.to,
            cc: (dto.cc ?? []).filter((email) => !dto.to.includes(email)),
            sender: this.mergeSender(dto.sender, prev.sender),
        }
        await this.prisma.appSetting.upsert({
            where: { key: MOIT_EMAIL_SETTING_KEY },
            create: { key: MOIT_EMAIL_SETTING_KEY, value: value as Prisma.InputJsonValue, updatedBy: actorId ?? null },
            update: { value: value as Prisma.InputJsonValue, updatedBy: actorId ?? null },
        })
        return this.getSetting()
    }

    private async publishedBulletin(id: string) {
        const bulletin = await this.prisma.priceBulletin.findUnique({ where: { id } })
        if (!bulletin) throw new NotFoundException('PRICE_BULLETIN_NOT_FOUND')
        // Bản nháp còn sửa được giá: gửi Bộ rồi mới sửa thì văn bản đã gửi sai.
        if (bulletin.status !== PriceBulletinStatus.PUBLISHED) {
            throw new BadRequestException('Chỉ gửi Bộ Công Thương bảng giá đã phát hành.')
        }
        return bulletin
    }

    /** Dữ liệu cho hộp xác nhận trước khi gửi: người nhận, tiêu đề, tên file, lần gửi trước. */
    async draft(id: string) {
        const bulletin = await this.publishedBulletin(id)
        const setting = await this.getSetting()
        const from = setting.sender.mode === 'CUSTOM' && setting.sender.fromEmail ? fromHeader(setting.sender) : setting.systemFrom
        const sender = bulletin.moitEmailSentBy
            ? await this.prisma.user.findUnique({ where: { id: bulletin.moitEmailSentBy }, select: { name: true, username: true } })
            : null
        return {
            from,
            to: setting.to,
            cc: setting.cc,
            subject: moitEmailSubject(bulletin.effectiveFrom),
            body: '',
            fileName: moitAttachmentName(bulletin.decisionNo, bulletin.effectiveFrom),
            decisionNo: bulletin.decisionNo,
            lastSent: bulletin.moitEmailSentAt
                ? { at: bulletin.moitEmailSentAt, by: sender?.name || sender?.username || null, to: bulletin.moitEmailSentTo }
                : null,
            history: await this.history(id),
        }
    }

    /** Các lần gửi gần nhất của bảng giá (cả lỗi), mới nhất trước. */
    async history(bulletinId: string) {
        const rows = await this.prisma.priceBulletinEmailLog.findMany({
            where: { bulletinId },
            orderBy: { createdAt: 'desc' },
            take: 20,
        })
        const userIds = [...new Set(rows.map((r) => r.sentBy).filter((v): v is string => !!v))]
        const users = userIds.length
            ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, username: true } })
            : []
        const nameOf = new Map(users.map((u) => [u.id, u.name || u.username]))
        return rows.map((r) => ({
            id: r.id,
            at: r.createdAt,
            status: r.status as 'SENT' | 'FAILED',
            by: r.sentBy ? nameOf.get(r.sentBy) ?? null : null,
            from: r.fromAddr,
            to: r.toAddr,
            cc: r.ccAddr,
            subject: r.subject,
            error: r.error,
            serverResponse: r.serverResponse,
        }))
    }

    async send(id: string, dto: SendMoitEmailDto, actorId?: string) {
        const bulletin = await this.publishedBulletin(id)
        const setting = await this.getSetting()
        const to = dto.to?.length ? dto.to : setting.to
        const cc = (dto.cc ?? setting.cc).filter((email) => !to.includes(email))
        const subject = dto.subject?.trim() || moitEmailSubject(bulletin.effectiveFrom)

        // Mọi lần bấm gửi đều ghi nhật ký, kể cả lỗi trước khi tới máy chủ mail (mật khẩu đã lưu hỏng, không dựng được PDF).
        const log = {
            bulletinId: id,
            fromAddr: setting.sender.mode === 'CUSTOM' && setting.sender.fromEmail ? fromHeader(setting.sender) : setting.systemFrom,
            toAddr: to.join(', '),
            ccAddr: cc.length ? cc.join(', ') : null,
            subject,
            sentBy: actorId ?? null,
        }
        const fail = async (message: string, server: string | null, e: unknown) => {
            this.logger.warn(`Gửi quyết định giá ${id} tới ${log.toAddr} lỗi: ${server ?? message}`)
            await this.prisma.priceBulletinEmailLog.create({ data: { ...log, status: 'FAILED', error: message, serverResponse: server } })
            // 502: lỗi ở máy chủ mail / bước dựng file, không phải do dữ liệu người dùng nhập.
            throw new BadGatewayException({ code: 'MOIT_EMAIL_FAILED', message: server ? `${message} (Máy chủ: ${server.slice(0, 200)})` : message, cause: String(e) })
        }

        let account: MailAccount | undefined
        try {
            account = this.account((await this.stored()).value.sender)
        } catch (e: any) {
            return fail(e?.message ?? 'Không đọc được hộp thư gửi.', null, e)
        }
        let buffer: Buffer
        try {
            buffer = (await this.print.renderDecisionPdf(id)).buffer
        } catch (e) {
            return fail('Không dựng được file PDF quyết định — thử "Tải quyết định (PDF)" xem lỗi, rồi gửi lại.', null, e)
        }
        let info: { messageId?: string; response?: string }
        try {
            info = await this.mail.sendMail({
                to,
                cc: cc.length ? cc : undefined,
                subject,
                text: dto.body?.trim() || undefined,
                attachments: [
                    { filename: moitAttachmentName(bulletin.decisionNo, bulletin.effectiveFrom), content: buffer, contentType: 'application/pdf' },
                ],
            }, account)
        } catch (e) {
            const { message, server } = explainMailError(e)
            return fail(message, server, e)
        }

        const sentAt = new Date()
        const sentTo = [...to, ...cc.map((email) => `cc:${email}`)].join(', ')
        await this.prisma.$transaction([
            this.prisma.priceBulletinEmailLog.create({
                data: { ...log, status: 'SENT', messageId: info?.messageId ?? null, serverResponse: info?.response?.slice(0, 1000) ?? null },
            }),
            this.prisma.priceBulletin.update({
                where: { id },
                data: { moitEmailSentAt: sentAt, moitEmailSentBy: actorId ?? null, moitEmailSentTo: sentTo },
            }),
        ])
        return { sentAt, to, cc, subject }
    }
}
