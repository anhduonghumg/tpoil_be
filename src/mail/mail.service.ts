import { Injectable, Logger } from '@nestjs/common'
import * as nodemailer from 'nodemailer'

export interface MailAddress {
    email: string
    name?: string
}

type MailRecipient = string | MailAddress

export interface SendMailOptions {
    to: MailRecipient | MailRecipient[]
    cc?: MailRecipient | MailRecipient[]
    bcc?: MailRecipient | MailRecipient[]
    replyTo?: MailRecipient | MailRecipient[]
    subject: string
    text?: string
    html?: string
    attachments?: {
        filename: string
        content: Buffer | string
        contentType?: string
    }[]
}

/** Tài khoản SMTP riêng thay cho tài khoản hệ thống (VD hộp thư gửi Bộ Công Thương). */
export interface MailAccount {
    host: string
    port: number
    secure: boolean
    user: string
    pass: string
    /** Địa chỉ gửi hiển thị, VD '"Công ty Thiên Phúc" <kd@tpoil.vn>'. */
    from: string
}

@Injectable()
export class MailService {
    private readonly logger = new Logger(MailService.name)
    private readonly transporter: nodemailer.Transporter

    constructor() {
        const host = process.env.MAIL_HOST
        const port = Number(process.env.MAIL_PORT || 587)
        const secure = process.env.MAIL_SECURE === 'true'
        const user = process.env.MAIL_USER
        const pass = process.env.MAIL_PASS

        this.transporter = nodemailer.createTransport({
            host,
            port,
            secure,
            auth: user && pass ? { user, pass } : undefined,
        })
    }
    private normalizeRecipient(rec?: MailRecipient | MailRecipient[]) {
        if (!rec) return undefined
        const arr = Array.isArray(rec) ? rec : [rec]
        return arr.map((r) => (typeof r === 'string' ? r : r.name ? `"${r.name}" <${r.email}>` : r.email))
    }

    /** Địa chỉ gửi của tài khoản hệ thống, để màn cài đặt cho người dùng biết thư mặc định đi từ đâu. */
    systemFrom() {
        return process.env.MAIL_FROM || process.env.MAIL_USER || null
    }

    private transportFor(account: MailAccount) {
        return nodemailer.createTransport({
            host: account.host,
            port: account.port,
            secure: account.secure,
            auth: { user: account.user, pass: account.pass },
        })
    }

    /** Chỉ đăng nhập thử SMTP, không gửi thư. Lỗi thì ném ra nguyên văn máy chủ trả (VD 535). */
    async verifyAccount(account: MailAccount) {
        await this.transportFor(account).verify()
        return true
    }

    /** `account` bỏ trống = gửi bằng tài khoản hệ thống trong .env. */
    async sendMail(options: SendMailOptions, account?: MailAccount) {
        const from = account?.from || process.env.MAIL_FROM || process.env.MAIL_USER
        const to = this.normalizeRecipient(options.to)
        const cc = this.normalizeRecipient(options.cc)
        const bcc = this.normalizeRecipient(options.bcc)
        const replyTo = this.normalizeRecipient(options.replyTo)

        const mailOptions: nodemailer.SendMailOptions = {
            from,
            to,
            cc,
            bcc,
            replyTo: replyTo?.[0],
            subject: options.subject,
            text: options.text,
            html: options.html,
            attachments: options.attachments,
        }

        this.logger.log(`Sending email | to=${to} | cc=${cc} | subject="${options.subject}"`)

        const info = await (account ? this.transportFor(account) : this.transporter).sendMail(mailOptions)

        this.logger.log(`Email sent | messageId=${info.messageId} | response=${info.response}`)

        return info
    }
}
