import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { recordAudit } from 'src/audit/audit-record'
import { EasySignClient } from 'src/infra/easysign/easysign-client'
import { checkOnlySignaturesAdded } from './pdf-revision-check'
import { commonName, listSignatureRanges, sameTaxCode, sha256, SignedCertificateInfo, VerifiedPdfSignature, verifyPdfSignature } from './pdf-signature-check'
import { RevocationResult, SigningTrustService, TrustStatus } from './signing-trust.service'
import { SigningSettingsService } from './signing-settings.service'
import { driveSafe, SigningStorageService, vnStamp } from './signing-storage.service'
import { signingMetadata } from './document-signing.service'
import { extractPdfs, IntakeUpload } from './buyer-intake'

export type IntakeResult = {
    fileName: string
    /** VALID / NEEDS_REVIEW: đã nhận; INVALID: kiểm tra không đạt; UNMATCHED: không khớp chứng từ nào;
     *  DUPLICATE: đã nhận file này rồi; SKIPPED: không phải PDF…; ERROR: lỗi khác. */
    result: 'VALID' | 'NEEDS_REVIEW' | 'INVALID' | 'UNMATCHED' | 'DUPLICATE' | 'SKIPPED' | 'ERROR'
    message?: string
    documentId?: string
    title?: string
    documentNo?: string | null
    customerPartyId?: string | null
}

export const MAX_BUYER_PDF_BYTES = 15 * 1024 * 1024
/** Đồng hồ máy khách lệch vài phút là thường; ghi giờ ký sau lúc nhận quá mức này thì đáng ngờ. */
const CLOCK_SKEW_MS = 10 * 60_000

export type BuyerSignatureCheck = {
    certificate: SignedCertificateInfo
    trust: { status: TrustStatus; chain: { subject: string; fingerprintSha256: string; validTo: string }[] }
    revocation: RevocationResult
}

export type BuyerVerification = {
    sellerDocumentId: string
    signatures: BuyerSignatureCheck[]
    taxCodeExpected: string | null
    taxCodeMatched: boolean
    invalidReasons: string[]
    reviewReasons: string[]
    warnings: string[]
}

const TRUST_TEXT: Record<TrustStatus, string> = {
    TRUSTED: '',
    UNTRUSTED: 'chứng thư không nối được lên chứng thư gốc tin cậy',
    INCOMPLETE: 'không dựng được đủ chuỗi chứng thư lên gốc',
    NO_ANCHORS: 'chưa cấu hình chứng thư gốc tin cậy (Cài đặt → Ký số HSM)',
}

/**
 * Nhận bản khách (bên mua) tự ký rồi gửi lại — qua nhân viên tải lên (Zalo, email…) hoặc qua link.
 *
 * Hợp lệ khi: (1) file bắt đầu đúng bằng một bản bên bán đã ký của chứng từ này; (2) phần nối thêm chỉ
 * thêm chữ ký/ô ký; (3) chữ ký mới đúng mật mã; (4) chứng thư nối lên gốc tin cậy; (5) còn hiệu lực
 * lúc ký, không bị thu hồi; (6) MST trong chứng thư trùng MST khách.
 * Trượt 1–3 hoặc chứng thư hết hạn / bị thu hồi → INVALID (không giữ file). Chỉ vướng 4, 6 hoặc không
 * hỏi được thu hồi → NEEDS_REVIEW (người có quyền ký chấp nhận / từ chối, bắt buộc ghi lý do).
 */
@Injectable()
export class BuyerSignatureService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly storage: SigningStorageService,
        private readonly trust: SigningTrustService,
        private readonly settings: SigningSettingsService,
        private readonly easySign: EasySignClient,
    ) {}

    /**
     * Thư mục Drive, tên chứng từ và MST khách lấy từ chính bản công ty đã ký (nên dùng được cho mọi
     * loại chứng từ). `expectedTaxCode` để trống thì lấy MST hiện tại của khách trên chứng từ.
     */
    async receive(input: {
        sourceType: string
        sourceKey: string
        expectedTaxCode?: string | null
        pdf: Buffer
        originalFilename: string
        channel: 'STAFF_UPLOAD' | 'CUSTOMER_LINK'
        /** Người tải lên; link của khách thì là người gửi link. */
        userId: string
    }) {
        const receivedAt = this.now()
        const { pdf } = input
        if (pdf.length > MAX_BUYER_PDF_BYTES) throw new BadRequestException({ code: 'BUYER_PDF_TOO_LARGE', message: 'File quá lớn (tối đa 15 MB).' })
        if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
            throw new BadRequestException({ code: 'BUYER_FILE_NOT_PDF', message: 'File không phải PDF.' })
        }
        const signedHash = sha256(pdf)
        const duplicate = await this.prisma.signingDocument.findFirst({
            where: { sourceType: input.sourceType, sourceKey: input.sourceKey, party: 'BUYER', signedHash, status: { not: 'INVALID' } },
            select: { createdAt: true },
        })
        if (duplicate) {
            throw new ConflictException({
                code: 'BUYER_FILE_ALREADY_RECEIVED',
                message: `File này đã nhận lúc ${duplicate.createdAt.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}.`,
            })
        }

        // (1) Bản bên bán nào là phần đầu của file khách gửi — so mã băm, không cần tải lại từ Drive.
        const sellers = await this.prisma.signingDocument.findMany({
            where: { sourceType: input.sourceType, sourceKey: input.sourceKey, party: 'SELLER', status: 'SIGNED' },
            select: {
                id: true,
                signedHash: true,
                fileSize: true,
                sourceHash: true,
                title: true,
                documentNo: true,
                customerPartyId: true,
                driveFolderId: true,
                storageKey: true,
                drivePath: true,
                documentDate: true,
            },
            orderBy: { createdAt: 'desc' },
        })
        const title = `${sellers[0]?.title ?? 'Chứng từ'} — bản khách ký`
        const seller = sellers.find((s) => s.fileSize && s.fileSize <= pdf.length && sha256(pdf.subarray(0, s.fileSize)) === s.signedHash)
        const invalid = async (reason: string, sellerId?: string) => {
            await this.prisma.signingDocument.create({
                data: {
                    sourceType: input.sourceType,
                    sourceKey: input.sourceKey,
                    customerPartyId: sellers[0]?.customerPartyId ?? null,
                    documentNo: sellers[0]?.documentNo ?? null,
                    sourceHash: sellers.find((s) => s.id === sellerId)?.sourceHash ?? sellers[0]?.sourceHash ?? '0'.repeat(64),
                    title,
                    party: 'BUYER',
                    parentId: sellerId ?? null,
                    channel: input.channel,
                    provider: 'CUSTOMER',
                    status: 'INVALID',
                    unsignedHash: sellerId ? sellers.find((s) => s.id === sellerId)!.signedHash : null,
                    signedHash,
                    fileSize: pdf.length,
                    originalFilename: input.originalFilename.slice(0, 255),
                    error: reason.slice(0, 1000),
                    createdById: input.userId,
                    completedAt: receivedAt,
                },
            })
            await this.audit('DOCUMENT_SIGN_FAILED', { ...input, title }, `Bản khách ký "${input.originalFilename}" không hợp lệ: ${reason}`)
            throw new BadRequestException({ code: 'BUYER_SIGNATURE_INVALID', message: reason })
        }
        if (!seller) {
            return invalid(
                sellers.length
                    ? 'Không phải bản công ty đã gửi: file khách ký không chứa nguyên vẹn bản đã có chữ ký công ty (khách có thể đã ký lên bản in, bản chưa ký hoặc bản của đơn khác).'
                    : 'Đơn này chưa có bản công ty đã ký để khách ký lên.',
            )
        }
        if (pdf.length === seller.fileSize) return invalid('File giống hệt bản công ty gửi — khách chưa ký.', seller.id)
        const sellerPdf = pdf.subarray(0, seller.fileSize!)

        // (2) Chỉ thêm chữ ký.
        try {
            await checkOnlySignaturesAdded(sellerPdf, pdf)
        } catch (error) {
            return invalid(error instanceof Error ? error.message : 'Tài liệu đã bị sửa.', seller.id)
        }

        // (3) Chữ ký mới đúng mật mã.
        const newRanges = listSignatureRanges(pdf).filter((r) => r.offset >= sellerPdf.length)
        if (!newRanges.length) return invalid('File không có chữ ký số mới của khách.', seller.id)
        const verified: VerifiedPdfSignature[] = []
        for (const range of newRanges) {
            try {
                const sig = verifyPdfSignature(pdf, range)
                if (sig.range.firstLen < sellerPdf.length) throw new Error('Chữ ký của khách không phủ bản công ty gửi.')
                verified.push(sig)
            } catch (error) {
                return invalid(error instanceof Error ? error.message : 'Chữ ký số không hợp lệ.', seller.id)
            }
        }

        // (4)(5) Chuỗi chứng thư, hiệu lực lúc ký, thu hồi.
        const invalidReasons: string[] = []
        const reviewReasons: string[] = []
        const warnings: string[] = []
        const signatures: BuyerSignatureCheck[] = []
        for (const sig of verified) {
            const who = commonName(sig.info.subject)
            const claimed = sig.info.signingTime ? new Date(sig.info.signingTime) : null
            const at = claimed ?? receivedAt
            if (claimed && claimed.getTime() > receivedAt.getTime() + CLOCK_SKEW_MS) {
                reviewReasons.push(`${who}: thời điểm ký ghi trong file (${claimed.toISOString()}) sau lúc nhận file.`)
            }
            if (at < new Date(sig.info.validFrom) || at > new Date(sig.info.validTo)) {
                invalidReasons.push(`Chứng thư của ${who} không còn hiệu lực lúc ký (hiệu lực ${sig.info.validFrom.slice(0, 10)} → ${sig.info.validTo.slice(0, 10)}).`)
            }
            const chain = await this.trust.validateChain(sig.signer, sig.certificates, at)
            if (chain.status !== 'TRUSTED') reviewReasons.push(`${who}: ${TRUST_TEXT[chain.status]}.`)
            warnings.push(...chain.warnings)
            const revocation = await this.trust.revocation(sig.signer, chain.issuer)
            signatures.push({
                certificate: sig.info,
                trust: { status: chain.status, chain: chain.chain },
                revocation,
            })
        }
        await this.fillRevocationFromEasySign(pdf, sellerPdf, signatures)
        for (const s of signatures) {
            const who = commonName(s.certificate.subject)
            if (s.revocation.status === 'REVOKED') {
                invalidReasons.push(`Chứng thư của ${who} đã bị thu hồi${s.revocation.revokedAt ? ` (${s.revocation.revokedAt.slice(0, 10)})` : ''}.`)
            }
            if (s.revocation.status === 'UNKNOWN') {
                reviewReasons.push(`${who}: chưa kiểm tra được thu hồi (${s.revocation.detail ?? 'không rõ'}).`)
            }
        }

        // (6) MST.
        const expectedTaxCode =
            input.expectedTaxCode !== undefined
                ? input.expectedTaxCode
                : seller.customerPartyId
                  ? ((await this.prisma.party.findUnique({ where: { id: seller.customerPartyId }, select: { taxCode: true } }))?.taxCode?.trim() ?? null)
                  : null
        const taxCodeMatched = signatures.some((s) => sameTaxCode(s.certificate.taxCode, expectedTaxCode))
        if (!taxCodeMatched) {
            reviewReasons.push(
                expectedTaxCode
                    ? `MST trong chứng thư (${signatures.map((s) => s.certificate.taxCode ?? 'không có').join(', ')}) khác MST khách trên chứng từ (${expectedTaxCode}).`
                    : 'Khách trên chứng từ chưa có MST để đối chiếu với chứng thư.',
            )
        }
        if (invalidReasons.length) return invalid(invalidReasons.join(' '), seller.id)

        const primary = signatures.find((s) => sameTaxCode(s.certificate.taxCode, expectedTaxCode)) ?? signatures[signatures.length - 1]
        const status = reviewReasons.length ? 'NEEDS_REVIEW' : 'VALID'
        const verification: BuyerVerification = {
            sellerDocumentId: seller.id,
            signatures,
            taxCodeExpected: expectedTaxCode,
            taxCodeMatched,
            invalidReasons,
            reviewReasons,
            warnings,
        }

        // Kho VPS: chỉ lưu phần khách nối thêm sau bản công ty ký (đọc ra thì ghép lại). Bản sao Drive nằm cạnh
        // bản công ty ký, worker đẩy lên sau.
        const stored = await this.storage.save(pdf, seller)
        const saved = await this.prisma.signingDocument.create({
                data: {
                    sourceType: input.sourceType,
                    sourceKey: input.sourceKey,
                    customerPartyId: seller.customerPartyId,
                    documentNo: seller.documentNo,
                    documentDate: seller.documentDate,
                    sourceHash: seller.sourceHash,
                    title,
                    party: 'BUYER',
                    parentId: seller.id,
                    channel: input.channel,
                    provider: 'CUSTOMER',
                    status,
                    unsignedHash: seller.signedHash!,
                    ...stored,
                    fileName: `${driveSafe(seller.documentNo ?? 'CHUNG_TU')}_KS_KhachKy_${vnStamp(receivedAt)}.pdf`,
                    drivePath: seller.drivePath,
                    originalFilename: input.originalFilename.slice(0, 255),
                    certificate: primary.certificate,
                    signerTaxCode: primary.certificate.taxCode,
                    verification: verification as unknown as Prisma.InputJsonValue,
                    createdById: input.userId,
                    completedAt: receivedAt,
                },
                select: signingMetadata,
            })
        await this.storage.queueDriveSync(saved.id)
        await this.audit(
            'DOCUMENT_SIGNED',
            { ...input, title },
            `Nhận bản khách ký (${commonName(primary.certificate.subject)}) — ${status === 'VALID' ? 'hợp lệ' : 'cần xem lại'}${
                input.channel === 'STAFF_UPLOAD' ? ', nhân viên tải lên' : ', khách tải qua link'
            }`,
        )
        return saved
    }

    /** Giờ nhận file — tách ra để test giả lập được "thời điểm hiện tại". */
    protected now() {
        return new Date()
    }

    /**
     * File khách gửi lại thuộc chứng từ nào: bản khách ký = bản công ty ký + phần nối thêm, nên ở mỗi chỗ kết thúc
     * một lần lưu (%%EOF) tính mã băm phần đầu file và tra trong các bản công ty đã ký. Không cần tên file.
     */
    async matchSource(pdf: Buffer): Promise<{ sourceType: string; sourceKey: string } | null> {
        const text = pdf.toString('latin1')
        const cuts = new Set<number>()
        for (const m of text.matchAll(/%%EOF(\r\n|\r|\n)?/g)) {
            cuts.add((m.index ?? 0) + 5)
            cuts.add((m.index ?? 0) + m[0].length)
        }
        const hashes = [...cuts].filter((cut) => cut <= pdf.length).map((cut) => sha256(pdf.subarray(0, cut)))
        if (!hashes.length) return null
        return this.prisma.signingDocument.findFirst({
            where: { party: 'SELLER', status: 'SIGNED', signedHash: { in: hashes } },
            orderBy: { completedAt: 'desc' },
            select: { sourceType: true, sourceKey: true },
        })
    }

    /**
     * Nhận cả gói khách gửi lại (PDF lẻ, ZIP, RAR): giải nén, tự nhận chứng từ của từng file, kiểm tra như
     * nhận từng file, trả kết quả từng file. Dùng cho cả gửi trong ngày (1 file) lẫn cuối tháng (cả gói).
     */
    async receiveMany(uploads: IntakeUpload[], userId: string, channel: 'STAFF_UPLOAD' | 'CUSTOMER_LINK' = 'STAFF_UPLOAD') {
        let extracted: Awaited<ReturnType<typeof extractPdfs>>
        try {
            extracted = await extractPdfs(uploads)
        } catch (error) {
            throw new BadRequestException({ code: 'BUYER_INTAKE_TOO_LARGE', message: error instanceof Error ? error.message : String(error) })
        }
        const results: IntakeResult[] = extracted.skipped.map((s) => ({ fileName: s.name, result: 'SKIPPED' as const, message: s.reason }))
        for (const file of extracted.pdfs) {
            const fileName = file.from ? `${file.from} › ${file.name}` : file.name
            const match = await this.matchSource(file.buffer)
            if (!match) {
                results.push({
                    fileName,
                    result: 'UNMATCHED',
                    message: 'Không khớp chứng từ nào công ty đã ký (gửi nhầm file, ký lên bản in, hoặc bản chưa có chữ ký công ty).',
                })
                continue
            }
            try {
                const row = await this.receive({ ...match, pdf: file.buffer, originalFilename: file.name, channel, userId })
                const reasons = (row.verification as { reviewReasons?: string[] } | null)?.reviewReasons ?? []
                results.push({
                    fileName,
                    result: row.status as 'VALID' | 'NEEDS_REVIEW',
                    message: reasons.join(' '),
                    documentId: row.id,
                    title: row.title,
                    documentNo: row.documentNo,
                    customerPartyId: row.customerPartyId,
                })
            } catch (error) {
                const response = (error as { getResponse?: () => unknown }).getResponse?.() as { code?: string; message?: string } | undefined
                const message = response?.message ?? (error instanceof Error ? error.message : String(error))
                results.push({
                    fileName,
                    result: response?.code === 'BUYER_FILE_ALREADY_RECEIVED' ? 'DUPLICATE' : response?.code === 'BUYER_SIGNATURE_INVALID' ? 'INVALID' : 'ERROR',
                    message,
                })
            }
        }
        const count = (r: IntakeResult['result']) => results.filter((x) => x.result === r).length
        return {
            results,
            summary: {
                received: count('VALID') + count('NEEDS_REVIEW'),
                valid: count('VALID'),
                needsReview: count('NEEDS_REVIEW'),
                invalid: count('INVALID'),
                unmatched: count('UNMATCHED'),
                duplicate: count('DUPLICATE'),
                skipped: count('SKIPPED'),
                error: count('ERROR'),
            },
        }
    }

    async review(input: { documentId: string; accept: boolean; note: string; userId: string }) {
        const note = input.note.trim()
        if (note.length < 5) throw new BadRequestException({ code: 'REVIEW_NOTE_REQUIRED', message: 'Ghi rõ lý do (ít nhất 5 ký tự).' })
        const row = await this.prisma.signingDocument.findFirst({
            where: { id: input.documentId, party: 'BUYER' },
            select: { id: true, status: true, title: true, sourceKey: true },
        })
        if (!row) throw new NotFoundException('SIGNING_DOCUMENT_NOT_FOUND')
        const updated = await this.prisma.signingDocument.updateMany({
            where: { id: row.id, status: 'NEEDS_REVIEW' },
            data: { status: input.accept ? 'ACCEPTED' : 'REJECTED', reviewedById: input.userId, reviewedAt: new Date(), reviewNote: note },
        })
        if (updated.count !== 1) throw new ConflictException({ code: 'REVIEW_NOT_PENDING', message: 'Bản này không còn chờ xem lại.' })
        await this.audit(
            input.accept ? 'DOCUMENT_SIGNED' : 'DOCUMENT_SIGN_FAILED',
            { sourceKey: row.sourceKey, title: row.title, userId: input.userId },
            `${input.accept ? 'Chấp nhận' : 'Từ chối'} bản khách ký sau khi xem lại: ${note}`,
        )
        return this.prisma.signingDocument.findUnique({ where: { id: row.id }, select: signingMetadata })
    }

    /** OCSP không hỏi được thì thử kết quả kiểm tra của EasySign (nếu đang cấu hình) cho các chữ ký mới. */
    private async fillRevocationFromEasySign(pdf: Buffer, sellerPdf: Buffer, signatures: BuyerSignatureCheck[]) {
        if (!signatures.some((s) => s.revocation.status === 'UNKNOWN')) return
        const environment = await this.settings.activeEnvironment()
        if (!environment) return
        try {
            const conn = await this.settings.connection(environment)
            const checks = await this.easySign.verifyPdf(conn, pdf)
            const sellerCount = listSignatureRanges(sellerPdf).length
            const fresh = checks.filter((c) => c.revision > sellerCount).sort((a, b) => a.revision - b.revision)
            signatures.forEach((s, i) => {
                const status = fresh[i]?.certificateVfDTOs?.[0]?.revocationStatus
                if (s.revocation.status !== 'UNKNOWN' || !status) return
                if (status === 'GOOD') s.revocation = { status: 'GOOD', source: 'NONE', detail: 'Theo kiểm tra của EasySign' }
                if (status === 'REVOKED') s.revocation = { status: 'REVOKED', source: 'NONE', detail: 'Theo kiểm tra của EasySign' }
            })
        } catch {
            /* Không có EasySign thì giữ "chưa kiểm tra được" để người duyệt xem. */
        }
    }

    private audit(action: string, input: { sourceKey: string; title: string; userId: string }, summary: string) {
        return recordAudit(this.prisma, {
            entityType: 'SIGNED_DOCUMENT',
            action,
            entityCode: input.sourceKey.slice(0, 100),
            entityName: input.title,
            summary,
            actorId: input.userId,
        })
    }
}
