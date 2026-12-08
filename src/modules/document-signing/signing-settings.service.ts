import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { SigningCertificate, SigningEnvironment, SigningProviderConfig } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { decryptSecret, encryptSecret } from 'src/common/crypto/secret-box'
import { recordAudit } from 'src/audit/audit-record'
import { EasySignClient, EasySignConnection, EasySignError, EasySignToken } from 'src/infra/easysign/easysign-client'
import { commonName, describeCertificate } from './pdf-signature-check'
import {
    CreateSigningCertificateDto,
    UpdateSigningCertificateDto,
    UpdateSigningConnectionDto,
} from './dto/signing-settings.dto'

const ENV_LABEL: Record<SigningEnvironment, string> = { TEST: 'Thử nghiệm', PRODUCTION: 'Thật' }

/** Lỗi EasySign → lỗi 400 có câu tiếng Việt cho màn hình. */
export function easySignFailure(error: unknown, fallback = 'EASYSIGN_FAILED'): never {
    if (error instanceof EasySignError) throw new BadRequestException({ code: error.code, message: error.message })
    if (error instanceof Error && !(error as any).status) throw new BadRequestException({ code: fallback, message: error.message })
    throw error
}

/**
 * Cấu hình ký số HSM (EasySign): kết nối theo môi trường + chứng thư số + người được ký.
 * Mật khẩu và PIN mã hóa bằng secret-box, không bao giờ trả về trình duyệt — màn chỉ thấy cờ "đã có".
 */
@Injectable()
export class SigningSettingsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly easySign: EasySignClient,
    ) {}

    async settings() {
        const [configs, certificates, users] = await Promise.all([
            this.prisma.signingProviderConfig.findMany(),
            this.prisma.signingCertificate.findMany({
                orderBy: [{ environment: 'asc' }, { createdAt: 'asc' }],
                include: { users: { select: { userId: true } } },
            }),
            this.prisma.user.findMany({
                where: { isActive: true },
                select: { id: true, username: true, name: true },
                orderBy: { username: 'asc' },
            }),
        ])
        const describe = (environment: SigningEnvironment) => {
            const row = configs.find((c) => c.environment === environment)
            return {
                environment,
                configured: !!row,
                active: row?.active ?? false,
                baseUrl: row?.baseUrl ?? '',
                username: row?.username ?? '',
                hasPassword: !!row?.password,
                updatedAt: row?.updatedAt ?? null,
            }
        }
        return {
            provider: 'EasySign',
            activeEnvironment: configs.find((c) => c.active)?.environment ?? null,
            environments: [describe(SigningEnvironment.TEST), describe(SigningEnvironment.PRODUCTION)],
            certificates: certificates.map((c) => this.describeCertificate(c, c.users.map((u) => u.userId))),
            users,
        }
    }

    async updateConnection(dto: UpdateSigningConnectionDto, actorId: string) {
        const current = await this.prisma.signingProviderConfig.findUnique({ where: { environment: dto.environment } })
        const username = dto.username?.trim() || current?.username
        const password = dto.password?.trim() ? encryptSecret(dto.password.trim()) : current?.password
        if (!username || !password) {
            throw new BadRequestException({
                code: 'EASYSIGN_CREDENTIALS_REQUIRED',
                message: 'Nhập đủ tài khoản và mật khẩu EasySign.',
            })
        }
        const baseUrl = dto.baseUrl.trim().replace(/\/+$/, '')
        const anyActive = await this.prisma.signingProviderConfig.count({ where: { active: true } })
        const row = await this.prisma.signingProviderConfig.upsert({
            where: { environment: dto.environment },
            create: { environment: dto.environment, active: anyActive === 0, baseUrl, username, password, updatedById: actorId },
            update: { baseUrl, username, password, updatedById: actorId, version: { increment: 1 } },
        })
        this.easySign.invalidate()
        await recordAudit(this.prisma, {
            entityType: 'SIGNING_SETTINGS',
            action: current ? 'UPDATE' : 'CREATE',
            entityId: row.id,
            entityName: `EasySign – ${ENV_LABEL[row.environment]}`,
            summary: `Lưu kết nối EasySign (${ENV_LABEL[row.environment]}): ${baseUrl}, tài khoản ${username}${dto.password?.trim() ? ', đổi mật khẩu' : ''}`,
            actorId,
        })
        return this.settings()
    }

    async activate(environment: SigningEnvironment, actorId: string) {
        const target = await this.prisma.signingProviderConfig.findUnique({ where: { environment } })
        if (!target) {
            throw new BadRequestException({
                code: 'EASYSIGN_CONFIG_NOT_FOUND',
                message: 'Môi trường này chưa được cấu hình. Nhập và lưu kết nối trước.',
            })
        }
        await this.prisma.$transaction([
            this.prisma.signingProviderConfig.updateMany({ where: { environment: { not: environment } }, data: { active: false } }),
            this.prisma.signingProviderConfig.update({ where: { environment }, data: { active: true } }),
        ])
        await recordAudit(this.prisma, {
            entityType: 'SIGNING_SETTINGS',
            action: 'SIGNING_ENVIRONMENT_SWITCHED',
            entityId: target.id,
            entityName: `EasySign – ${ENV_LABEL[environment]}`,
            summary: `Chuyển ký số sang môi trường ${ENV_LABEL[environment]}`,
            actorId,
        })
        return this.settings()
    }

    async testConnection(environment: SigningEnvironment) {
        const conn = await this.connection(environment)
        try {
            const { expiresAt } = await this.easySign.authenticate(conn)
            return { ok: true, tokenExpiresAt: expiresAt }
        } catch (error) {
            easySignFailure(error)
        }
    }

    async templates(environment: SigningEnvironment) {
        const conn = await this.connection(environment)
        try {
            return await this.easySign.templates(conn)
        } catch (error) {
            easySignFailure(error)
        }
    }

    async createCertificate(dto: CreateSigningCertificateDto, actorId: string) {
        const conn = await this.connection(dto.environment)
        const serial = dto.serial.trim().toLowerCase()
        const exists = await this.prisma.signingCertificate.findUnique({
            where: { environment_serial: { environment: dto.environment, serial } },
        })
        if (exists) throw new ConflictException({ code: 'CERTIFICATE_EXISTS', message: 'Chứng thư này đã được khai báo.' })
        const info = await this.lookup(conn, { serial, pin: dto.pin.trim() })
        const userIds = await this.validUsers(dto.userIds)
        const templateName = await this.templateName(conn, dto.templateId)
        const row = await this.prisma.signingCertificate.create({
            data: {
                environment: dto.environment,
                label: dto.label.trim(),
                serial,
                pin: encryptSecret(dto.pin.trim()),
                ...info,
                templateId: dto.templateId ?? null,
                templateName,
                createdById: actorId,
                updatedById: actorId,
                users: { create: userIds.map((userId) => ({ userId })) },
            },
        })
        await recordAudit(this.prisma, {
            entityType: 'SIGNING_CERTIFICATE',
            action: 'CREATE',
            entityId: row.id,
            entityCode: serial,
            entityName: row.label,
            summary: `Khai báo chứng thư ${row.label} (${commonName(row.subject)}), ${userIds.length} người được ký`,
            actorId,
        })
        return this.settings()
    }

    async updateCertificate(id: string, dto: UpdateSigningCertificateDto, actorId: string) {
        const current = await this.prisma.signingCertificate.findUnique({
            where: { id },
            include: { users: { select: { userId: true } } },
        })
        if (!current) throw new NotFoundException('SIGNING_CERTIFICATE_NOT_FOUND')
        const conn = await this.connection(current.environment)
        const pin = dto.pin?.trim()
        const info = pin ? await this.lookup(conn, { serial: current.serial, pin }) : {}
        const userIds = await this.validUsers(dto.userIds)
        const templateId = dto.templateId ?? null
        const templateName =
            templateId === current.templateId ? current.templateName : await this.templateName(conn, templateId)
        await this.prisma.$transaction([
            this.prisma.signingCertificateUser.deleteMany({ where: { certificateId: id } }),
            this.prisma.signingCertificate.update({
                where: { id },
                data: {
                    label: dto.label.trim(),
                    ...(pin ? { pin: encryptSecret(pin), ...info } : {}),
                    templateId,
                    templateName,
                    active: dto.active,
                    updatedById: actorId,
                    users: { create: userIds.map((userId) => ({ userId })) },
                },
            }),
        ])
        const before = new Set(current.users.map((u) => u.userId))
        const changes = [
            current.label !== dto.label.trim() && `tên "${dto.label.trim()}"`,
            pin && 'đổi PIN',
            templateId !== current.templateId && `mẫu chữ ký ${templateName ?? 'mặc định'}`,
            current.active !== dto.active && (dto.active ? 'bật dùng' : 'ngừng dùng'),
            (before.size !== userIds.length || userIds.some((u) => !before.has(u))) && `${userIds.length} người được ký`,
        ].filter(Boolean)
        await recordAudit(this.prisma, {
            entityType: 'SIGNING_CERTIFICATE',
            action: 'UPDATE',
            entityId: id,
            entityCode: current.serial,
            entityName: dto.label.trim(),
            summary: changes.length ? `Sửa chứng thư: ${changes.join(', ')}` : 'Lưu chứng thư (không đổi)',
            actorId,
        })
        return this.settings()
    }

    // ---------- Dùng chung với phần ký ----------

    async activeEnvironment(): Promise<SigningEnvironment | null> {
        const row = await this.prisma.signingProviderConfig.findFirst({ where: { active: true }, select: { environment: true } })
        return row?.environment ?? null
    }

    async connection(environment: SigningEnvironment): Promise<EasySignConnection> {
        const row = await this.prisma.signingProviderConfig.findUnique({ where: { environment } })
        if (!row) {
            throw new BadRequestException({
                code: 'EASYSIGN_CONFIG_NOT_FOUND',
                message: `Chưa cấu hình kết nối EasySign môi trường ${ENV_LABEL[environment]}.`,
            })
        }
        return this.toConnection(row)
    }

    certificateToken(cert: SigningCertificate): EasySignToken {
        const pin = decryptSecret(cert.pin)
        if (!pin) {
            throw new BadRequestException({
                code: 'CERTIFICATE_PIN_UNREADABLE',
                message: `Không đọc được PIN chứng thư "${cert.label}" (khóa mã hóa máy chủ đã đổi). Vào Cấu hình ký số nhập lại PIN.`,
            })
        }
        return { serial: cert.serial, pin }
    }

    describeCertificate(c: SigningCertificate, userIds: string[] = []) {
        return {
            id: c.id,
            environment: c.environment,
            label: c.label,
            serial: c.serial,
            subject: c.subject,
            signerName: commonName(c.subject),
            issuer: c.issuer,
            validFrom: c.validFrom,
            validTo: c.validTo,
            expired: c.validTo.getTime() < Date.now(),
            templateId: c.templateId,
            templateName: c.templateName,
            active: c.active,
            userIds,
            updatedAt: c.updatedAt,
        }
    }

    private toConnection(row: SigningProviderConfig): EasySignConnection {
        const password = decryptSecret(row.password)
        if (!password) {
            throw new BadRequestException({
                code: 'EASYSIGN_PASSWORD_UNREADABLE',
                message: 'Không đọc được mật khẩu EasySign (khóa mã hóa máy chủ đã đổi). Vào Cấu hình ký số nhập lại mật khẩu.',
            })
        }
        return { key: `${row.environment}:${row.version}`, baseUrl: row.baseUrl, username: row.username, password }
    }

    /** Hỏi EasySign chứng thư theo serial + PIN: vừa kiểm tra đúng PIN, vừa lấy thông tin chứng thư. */
    private async lookup(conn: EasySignConnection, token: EasySignToken) {
        let der: Buffer
        try {
            der = await this.easySign.getCertificate(conn, token)
        } catch (error) {
            easySignFailure(error)
        }
        const info = describeCertificate(der)
        if (info.serial.replace(/^0+/, '').toLowerCase() !== token.serial.replace(/^0+/, '').toLowerCase()) {
            throw new BadRequestException({ code: 'CERTIFICATE_SERIAL_MISMATCH', message: 'EasySign trả về chứng thư khác serial đã nhập.' })
        }
        return { subject: info.subject, issuer: info.issuer, validFrom: info.validFrom, validTo: info.validTo }
    }

    private async validUsers(ids: string[]) {
        const unique = [...new Set(ids)]
        if (!unique.length) return []
        const found = await this.prisma.user.findMany({ where: { id: { in: unique }, isActive: true }, select: { id: true } })
        if (found.length !== unique.length) {
            throw new BadRequestException({ code: 'SIGNER_USER_INVALID', message: 'Có người được ký không tồn tại hoặc đã khóa.' })
        }
        return unique
    }

    private async templateName(conn: EasySignConnection, templateId?: number | null) {
        if (!templateId) return null
        const templates = await this.easySign.templates(conn).catch((error) => easySignFailure(error))
        const found = templates.find((t) => t.id === templateId)
        if (!found) throw new BadRequestException({ code: 'SIGNATURE_TEMPLATE_NOT_FOUND', message: 'Không thấy mẫu chữ ký này trên EasySign.' })
        return found.name || `Mẫu #${found.id}`
    }
}
