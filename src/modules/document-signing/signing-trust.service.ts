import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { X509Certificate } from 'node:crypto'
import { BasicOCSPResponse, Certificate, OCSPRequest, OCSPResponse } from 'pkijs'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { recordAudit } from 'src/audit/audit-record'

export type TrustStatus = 'TRUSTED' | 'UNTRUSTED' | 'INCOMPLETE' | 'NO_ANCHORS'
export type TrustResult = {
    status: TrustStatus
    chain: { subject: string; fingerprintSha256: string; validTo: string }[]
    issuer: X509Certificate | null
    warnings: string[]
}
export type RevocationResult = {
    status: 'GOOD' | 'REVOKED' | 'UNKNOWN'
    source: 'OCSP' | 'NONE'
    detail?: string
    revokedAt?: string
}

const FETCH_TIMEOUT_MS = 10_000
const MAX_DEPTH = 6
const fingerprint = (c: X509Certificate) => c.fingerprint256.replace(/:/g, '').toLowerCase()
const issuedBy = (child: X509Certificate, parent: X509Certificate) => {
    try {
        return child.checkIssued(parent) && child.verify(parent.publicKey)
    } catch {
        return false
    }
}

/** "CA Issuers - URI:http://...\nOCSP - URI:http://..." → các URL theo loại. */
function accessUrls(cert: X509Certificate, kind: 'CA Issuers' | 'OCSP') {
    return (cert.infoAccess ?? '')
        .split('\n')
        .filter((line) => line.startsWith(kind))
        .map((line) => line.replace(/^.*?URI:/, '').trim())
        .filter((url) => /^https?:\/\//i.test(url))
}

/** Nhận DER hoặc PEM (.cer/.crt). */
export function parseCertificate(bytes: Buffer): X509Certificate {
    const text = bytes.toString('latin1')
    const pem = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(text)
    return new X509Certificate(pem ? Buffer.from(pem[1].replace(/\s+/g, ''), 'base64') : bytes)
}

/**
 * Độ tin cậy chữ ký của khách:
 * - Chuỗi chứng thư phải nối lên một chứng thư gốc tin cậy (VD Root CA quốc gia) do quản trị tải lên.
 *   Thiếu chứng thư trung gian thì tải theo địa chỉ "CA Issuers" ghi trong chứng thư.
 * - Trạng thái thu hồi hỏi OCSP theo địa chỉ ghi trong chứng thư; phản hồi OCSP phải có chữ ký hợp lệ.
 */
@Injectable()
export class SigningTrustService {
    private readonly logger = new Logger(SigningTrustService.name)

    constructor(private readonly prisma: PrismaService) {}

    async listRoots() {
        const rows = await this.prisma.signingTrustedRoot.findMany({
            orderBy: { createdAt: 'asc' },
            select: { id: true, subject: true, fingerprintSha256: true, validFrom: true, validTo: true, createdAt: true },
        })
        return rows
    }

    async addRoot(bytes: Buffer, actorId: string) {
        let cert: X509Certificate
        try {
            cert = parseCertificate(bytes)
        } catch {
            throw new BadRequestException({ code: 'ROOT_CERT_INVALID', message: 'File không phải chứng thư (.cer/.crt, DER hoặc PEM).' })
        }
        if (!issuedBy(cert, cert)) {
            throw new BadRequestException({ code: 'ROOT_CERT_NOT_SELF_SIGNED', message: 'Đây không phải chứng thư gốc (gốc phải tự ký).' })
        }
        if (!cert.ca) throw new BadRequestException({ code: 'ROOT_CERT_NOT_CA', message: 'Chứng thư này không phải của tổ chức cấp chứng thư (CA).' })
        const fp = fingerprint(cert)
        const exists = await this.prisma.signingTrustedRoot.findUnique({ where: { fingerprintSha256: fp } })
        if (exists) throw new ConflictException({ code: 'ROOT_CERT_EXISTS', message: 'Chứng thư gốc này đã có trong danh sách.' })
        const row = await this.prisma.signingTrustedRoot.create({
            data: {
                subject: cert.subject,
                fingerprintSha256: fp,
                der: new Uint8Array(cert.raw),
                validFrom: new Date(cert.validFrom),
                validTo: new Date(cert.validTo),
                createdById: actorId,
            },
        })
        await recordAudit(this.prisma, {
            entityType: 'SIGNING_SETTINGS',
            action: 'CREATE',
            entityId: row.id,
            entityCode: fp.slice(0, 16),
            entityName: 'Chứng thư gốc tin cậy',
            summary: `Thêm chứng thư gốc tin cậy: ${cert.subject.replace(/\n/g, ', ')} (SHA-256 ${fp})`,
            actorId,
        })
        return this.listRoots()
    }

    async removeRoot(id: string, actorId: string) {
        const row = await this.prisma.signingTrustedRoot.findUnique({ where: { id } })
        if (!row) throw new NotFoundException('ROOT_CERT_NOT_FOUND')
        await this.prisma.signingTrustedRoot.delete({ where: { id } })
        await recordAudit(this.prisma, {
            entityType: 'SIGNING_SETTINGS',
            action: 'DELETE',
            entityId: id,
            entityCode: row.fingerprintSha256.slice(0, 16),
            entityName: 'Chứng thư gốc tin cậy',
            summary: `Bỏ chứng thư gốc tin cậy: ${row.subject.replace(/\n/g, ', ')}`,
            actorId,
        })
        return this.listRoots()
    }

    async validateChain(signer: X509Certificate, attached: X509Certificate[], at: Date): Promise<TrustResult> {
        const anchors = (await this.prisma.signingTrustedRoot.findMany({ select: { der: true } })).map(
            (r) => new X509Certificate(Buffer.from(r.der)),
        )
        const pool = [...attached]
        const chain = [signer]
        const warnings: string[] = []
        const done = (status: TrustStatus): TrustResult => {
            for (const cert of chain.slice(1)) {
                if (at < new Date(cert.validFrom) || at > new Date(cert.validTo)) {
                    warnings.push(`Chứng thư cấp trên "${cert.subject.split('\n').find((l) => l.startsWith('CN=')) ?? cert.subject}" không còn hiệu lực lúc ký.`)
                }
            }
            return {
                status,
                issuer: chain[1] ?? null,
                warnings,
                chain: chain.map((c) => ({ subject: c.subject, fingerprintSha256: fingerprint(c), validTo: new Date(c.validTo).toISOString() })),
            }
        }

        let current = signer
        for (let depth = 0; depth < MAX_DEPTH; depth++) {
            const anchor = anchors.find((a) => fingerprint(a) === fingerprint(current) || issuedBy(current, a))
            if (anchor) {
                if (fingerprint(anchor) !== fingerprint(current)) chain.push(anchor)
                return done('TRUSTED')
            }
            if (issuedBy(current, current)) return done(anchors.length ? 'UNTRUSTED' : 'NO_ANCHORS')
            let issuer = pool.find((c) => fingerprint(c) !== fingerprint(current) && issuedBy(current, c)) ?? null
            if (!issuer) issuer = await this.fetchIssuer(current)
            if (!issuer) return done(anchors.length ? 'INCOMPLETE' : 'NO_ANCHORS')
            chain.push(issuer)
            current = issuer
        }
        return done('INCOMPLETE')
    }

    async revocation(cert: X509Certificate, issuer: X509Certificate | null): Promise<RevocationResult> {
        if (!issuer) return { status: 'UNKNOWN', source: 'NONE', detail: 'Không có chứng thư cấp trên để hỏi OCSP.' }
        const urls = accessUrls(cert, 'OCSP')
        if (!urls.length) return { status: 'UNKNOWN', source: 'NONE', detail: 'Chứng thư không ghi địa chỉ OCSP.' }
        const pkiCert = Certificate.fromBER(new Uint8Array(cert.raw))
        const pkiIssuer = Certificate.fromBER(new Uint8Array(issuer.raw))
        let lastError = ''
        for (const url of urls) {
            try {
                const request = new OCSPRequest()
                await request.createForCertificate(pkiCert, { hashAlgorithm: 'SHA-1', issuerCertificate: pkiIssuer })
                const res = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/ocsp-request', Accept: 'application/ocsp-response' },
                    body: new Uint8Array(request.toSchema(true).toBER()),
                    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                })
                if (!res.ok) throw new Error(`HTTP ${res.status}`)
                const response = OCSPResponse.fromBER(await res.arrayBuffer())
                if (response.responseStatus.valueBlock.valueDec !== 0 || !response.responseBytes) {
                    throw new Error(`OCSP trả trạng thái ${response.responseStatus.valueBlock.valueDec}`)
                }
                const basic = BasicOCSPResponse.fromBER(Uint8Array.from(response.responseBytes.response.valueBlock.valueHexView))
                if (!(await basic.verify({ trustedCerts: [pkiIssuer] }))) throw new Error('Chữ ký phản hồi OCSP không hợp lệ')
                const status = await basic.getCertificateStatus(pkiCert, pkiIssuer)
                if (!status.isForCertificate) throw new Error('Phản hồi OCSP không dành cho chứng thư này')
                if (status.status === 0) return { status: 'GOOD', source: 'OCSP' }
                if (status.status === 1) {
                    // certStatus revoked [1] { revocationTime GeneralizedTime, ... }
                    const certStatus = basic.tbsResponseData.responses[0]?.certStatus as
                        | { valueBlock?: { value?: { toDate?: () => Date }[] } }
                        | undefined
                    const revokedAt = certStatus?.valueBlock?.value?.[0]?.toDate?.()
                    return { status: 'REVOKED', source: 'OCSP', revokedAt: revokedAt ? revokedAt.toISOString() : undefined }
                }
                return { status: 'UNKNOWN', source: 'OCSP', detail: 'Máy chủ OCSP không biết chứng thư này.' }
            } catch (error) {
                lastError = error instanceof Error ? error.message : String(error)
                this.logger.warn(`OCSP ${url} lỗi: ${lastError}`)
            }
        }
        return { status: 'UNKNOWN', source: 'NONE', detail: `Không hỏi được OCSP: ${lastError}` }
    }

    private async fetchIssuer(cert: X509Certificate): Promise<X509Certificate | null> {
        for (const url of accessUrls(cert, 'CA Issuers')) {
            try {
                const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
                if (!res.ok) continue
                const issuer = parseCertificate(Buffer.from(await res.arrayBuffer()))
                if (issuedBy(cert, issuer)) return issuer
            } catch (error) {
                this.logger.warn(`Không tải được chứng thư cấp trên ${url}: ${String(error)}`)
            }
        }
        return null
    }
}
