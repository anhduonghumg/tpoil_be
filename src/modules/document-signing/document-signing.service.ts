import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { Prisma, SigningCertificate, SigningEnvironment } from '@prisma/client'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import archiver from 'archiver'
import { PassThrough } from 'node:stream'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { recordAudit } from 'src/audit/audit-record'
import { EasySignClient, EasySignConnection, EasySignSignatureCheck, EasySignSlot } from 'src/infra/easysign/easysign-client'
import { checkSignedPdf, commonName, sha256 } from './pdf-signature-check'
import { addEmptySignatureField } from './pdf-signature-field'
import { findSignatureSlots } from './signature-slot'
import { easySignFailure, SigningSettingsService } from './signing-settings.service'
import { drivePathOf, driveSafe, SigningStorageService, vnStamp } from './signing-storage.service'
import { QueueFactory } from 'src/infra/queue/queue.factory'

/** Hàng đợi ký nền (worker ký song song vài chứng từ một lúc). */
export const SIGNING_QUEUE = 'signing-batch'
export type SigningJob = { id: string; certificateId: string; userId: string; otpCode?: string }

/** Nơi lưu file trên Drive do nghiệp vụ quyết định: thư mục (dưới "KY SO") + tên gốc (VD số đơn). */
export type SigningStorageTarget = { folder: string[]; baseName: string }

/** Một chứng từ ký được, dựng từ tham số đã lưu ở hàng chờ. */
export type SignableDocument = {
    sourceKey: string
    title: string
    documentNo: string
    customerPartyId: string | null
    /** Ngày của chứng từ (ngày đơn, cuối kỳ…) — để lọc theo kỳ. */
    documentDate: Date | null
    /** Mã băm dữ liệu chứng từ: đổi nghĩa là nội dung đã khác. */
    hash: string
    /** Mã băm chỉ phần số liệu (không gồm câu chữ mẫu) — Theo dõi chứng từ dùng để đánh phiên bản bản giấy. */
    contentHash?: string
    /** Lý do chưa ký được (VD đơn chưa duyệt); không có là ký được. */
    blocked?: string
    storage: SigningStorageTarget
    /** PDF có ô ký của công ty (và ô ký trống của khách nếu mẫu có). */
    render: () => Promise<Buffer>
}

/** Mỗi loại chứng từ (đơn, bảng kê, biên bản…) đăng ký một nguồn ký. */
export interface SignableProvider {
    type: string
    label: string
    resolve(params: Record<string, unknown>): Promise<SignableDocument>
    /** Trong transaction lúc lưu: khóa chứng từ nếu cần, trả mã băm hiện tại. */
    currentHash?(tx: Prisma.TransactionClient, params: Record<string, unknown>): Promise<string>
}

export const signingMetadata = {
    id: true,
    sourceType: true,
    sourceKey: true,
    documentNo: true,
    documentDate: true,
    customerPartyId: true,
    title: true,
    party: true,
    parentId: true,
    channel: true,
    provider: true,
    environment: true,
    status: true,
    sourceHash: true,
    signedHash: true,
    certificateId: true,
    certificate: true,
    signerTaxCode: true,
    verification: true,
    fileName: true,
    originalFilename: true,
    error: true,
    reviewedById: true,
    reviewedAt: true,
    reviewNote: true,
    createdById: true,
    createdAt: true,
    startedAt: true,
    completedAt: true,
    sentAt: true,
} satisfies Prisma.SigningDocumentSelect

export type SigningVerification = {
    local: { ok: true }
    easySign:
        | {
              available: true
              integrity: boolean
              coverWholeDocument: boolean
              currentStatus: string
              revocationStatus: string
              signTimeStatus: string
              easyCACert: boolean
              signTime: string | null
          }
        | { available: false; error: string }
    warnings: string[]
}

const MAX_PDF_BYTES = 8 * 1024 * 1024
/** Đang ký quá lâu nghĩa là tiến trình ký đã chết (máy chủ khởi động lại) — trả về chờ ký. */
const STUCK_AFTER_MS = 15 * 60_000
/** Tài liệu người dùng tự tải lên để ký (không thuộc nghiệp vụ nào). */
export const UPLOAD_TYPE = 'UPLOAD'
/** Bản khách ký đã nhận (hợp lệ, đã chấp nhận, hoặc đang chờ xem lại). */
const BUYER_RECEIVED = ['VALID', 'ACCEPTED', 'NEEDS_REVIEW'] as const

export type SigningListFilter = {
    tab: 'pending' | 'signed' | 'cancelled'
    sourceType?: string
    customerPartyId?: string
    keyword?: string
    /** Kỳ chứng từ (ngày đơn, cuối kỳ bảng kê…), YYYY-MM-DD. */
    dateFrom?: string
    dateTo?: string
    /** Tình trạng khách ký: none = chưa nhận, unsent = chưa gửi khách, sent = đã gửi chờ khách ký,
     *  signed = đủ 2 bên, review = chờ xem lại. */
    buyer?: 'none' | 'unsent' | 'sent' | 'signed' | 'review'
}

const UPLOAD_LABEL = 'Tài liệu tự tải lên'
/** Ký ngay (không chạy nền) khi số chứng từ nhỏ — người dùng chờ kết quả trên màn. */
export const SIGN_NOW_LIMIT = 3

@Injectable()
export class DocumentSigningService {
    private readonly logger = new Logger(DocumentSigningService.name)
    private readonly providers = new Map<string, SignableProvider>()

    constructor(
        private readonly prisma: PrismaService,
        private readonly easySign: EasySignClient,
        private readonly settings: SigningSettingsService,
        private readonly storage: SigningStorageService,
        private readonly queues: QueueFactory,
    ) {}

    register(provider: SignableProvider) {
        this.providers.set(provider.type, provider)
    }

    provider(type: string) {
        const provider = this.providers.get(type)
        if (!provider) throw new BadRequestException({ code: 'SIGNING_TYPE_UNKNOWN', message: `Loại chứng từ "${type}" chưa hỗ trợ ký số.` })
        return provider
    }

    labels() {
        return [...[...this.providers.values()].map((p) => ({ type: p.type, label: p.label })), { type: UPLOAD_TYPE, label: UPLOAD_LABEL }]
    }

    /** Chứng thư người dùng được ký trong môi trường đang dùng — cho hộp chọn trên màn ký. */
    async signerOptions(userId: string) {
        const environment = await this.settings.activeEnvironment()
        if (!environment) return { environment: null, certificates: [] }
        const rows = await this.prisma.signingCertificate.findMany({
            where: { environment, active: true, users: { some: { userId } } },
            orderBy: { createdAt: 'asc' },
        })
        return { environment, certificates: rows.map((row) => this.settings.describeCertificate(row)) }
    }

    // ---------- Hàng chờ ----------

    /**
     * "In (KS)": mỗi chứng từ một dòng chờ ký. Chứng từ đang chờ thì không thêm dòng; nội dung đã có bản
     * ký thì báo lại bản đó; chưa ký được (VD đơn chưa duyệt) thì nêu lý do.
     */
    async enqueue(items: { type: string; params: Record<string, unknown> }[], userId: string) {
        const result = {
            created: [] as { id: string; title: string }[],
            pending: [] as { id: string; title: string }[],
            alreadySigned: [] as { id: string; title: string }[],
            blocked: [] as { title: string; reason: string }[],
        }
        for (const item of items) {
            const provider = this.provider(item.type)
            let doc: SignableDocument
            try {
                doc = await provider.resolve(item.params)
            } catch (error) {
                result.blocked.push({ title: provider.label, reason: error instanceof Error ? error.message : String(error) })
                continue
            }
            if (doc.blocked) {
                result.blocked.push({ title: doc.title, reason: doc.blocked })
                continue
            }
            const existing = await this.prisma.signingDocument.findFirst({
                where: {
                    sourceType: provider.type,
                    sourceKey: doc.sourceKey,
                    party: 'SELLER',
                    OR: [{ status: { in: ['PENDING', 'SIGNING'] } }, { status: 'SIGNED', sourceHash: doc.hash }],
                },
                select: { id: true, status: true, title: true },
            })
            if (existing) {
                ;(existing.status === 'SIGNED' ? result.alreadySigned : result.pending).push({ id: existing.id, title: existing.title })
                continue
            }
            try {
                const row = await this.prisma.signingDocument.create({
                    data: {
                        sourceType: provider.type,
                        sourceKey: doc.sourceKey,
                        params: item.params as Prisma.InputJsonValue,
                        customerPartyId: doc.customerPartyId,
                        documentNo: doc.documentNo,
                        documentDate: doc.documentDate,
                        sourceHash: doc.hash,
                        title: doc.title,
                        party: 'SELLER',
                        channel: 'EASYSIGN',
                        status: 'PENDING',
                        createdById: userId,
                    },
                    select: { id: true, title: true },
                })
                result.created.push(row)
            } catch (error) {
                // Hai người bấm cùng lúc: chỉ một dòng chờ (chỉ mục riêng phần trong DB).
                if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                    const row = await this.prisma.signingDocument.findFirst({
                        where: { sourceType: provider.type, sourceKey: doc.sourceKey, party: 'SELLER', status: { in: ['PENDING', 'SIGNING'] } },
                        select: { id: true, title: true },
                    })
                    if (row) result.pending.push(row)
                    continue
                }
                throw error
            }
        }
        return result
    }

    /** Điều kiện lọc dùng chung cho danh sách, đếm tiến độ và nén ZIP theo bộ lọc. */
    private listWhere(query: SigningListFilter): Prisma.SigningDocumentWhereInput {
        const status = query.tab === 'pending' ? { in: ['PENDING', 'SIGNING'] } : query.tab === 'signed' ? 'SIGNED' : 'CANCELLED'
        const keyword = query.keyword?.trim()
        const day = (value: string) => new Date(`${value}T00:00:00Z`)
        return {
            party: 'SELLER',
            status,
            ...(query.sourceType ? { sourceType: query.sourceType } : {}),
            ...(query.customerPartyId ? { customerPartyId: query.customerPartyId } : {}),
            ...(query.dateFrom || query.dateTo
                ? { documentDate: { ...(query.dateFrom ? { gte: day(query.dateFrom) } : {}), ...(query.dateTo ? { lte: day(query.dateTo) } : {}) } }
                : {}),
            ...(query.buyer === 'none' ? { children: { none: { party: 'BUYER', status: { in: [...BUYER_RECEIVED] } } } } : {}),
            ...(query.buyer === 'unsent' ? { sentAt: null, children: { none: { party: 'BUYER', status: { in: [...BUYER_RECEIVED] } } } } : {}),
            ...(query.buyer === 'sent' ? { sentAt: { not: null }, children: { none: { party: 'BUYER', status: { in: [...BUYER_RECEIVED] } } } } : {}),
            ...(query.buyer === 'signed' ? { children: { some: { party: 'BUYER', status: { in: ['VALID', 'ACCEPTED'] } } } } : {}),
            ...(query.buyer === 'review' ? { children: { some: { party: 'BUYER', status: 'NEEDS_REVIEW' } } } : {}),
            ...(keyword
                ? { OR: [{ documentNo: { contains: keyword, mode: 'insensitive' } }, { title: { contains: keyword, mode: 'insensitive' } }] }
                : {}),
        }
    }

    /** Id các bản đã ký khớp bộ lọc (tối đa 500) — "tải ZIP tất cả theo bộ lọc". */
    async idsFor(filter: Omit<SigningListFilter, 'tab'>) {
        const rows = await this.prisma.signingDocument.findMany({
            where: this.listWhere({ ...filter, tab: 'signed' }),
            orderBy: [{ customerPartyId: 'asc' }, { documentDate: 'asc' }],
            take: 501,
            select: { id: true },
        })
        if (rows.length > 500) throw new BadRequestException({ code: 'ZIP_TOO_MANY', message: 'Tối đa 500 file mỗi lần — lọc hẹp lại (khách, kỳ).' })
        return rows.map((r) => r.id)
    }

    async list(query: SigningListFilter & { page?: number; pageSize?: number }) {
        await this.recoverStuck()
        const where = this.listWhere(query)
        const pageSize = Math.min(query.pageSize ?? 50, 200)
        const page = Math.max(query.page ?? 1, 1)
        const [total, rows, counts] = await Promise.all([
            this.prisma.signingDocument.count({ where }),
            this.prisma.signingDocument.findMany({
                where,
                orderBy: query.tab === 'signed' ? { completedAt: 'desc' } : { createdAt: 'desc' },
                skip: (page - 1) * pageSize,
                take: pageSize,
                select: {
                    ...signingMetadata,
                    signingCertificate: { select: { label: true } },
                    children: { where: { party: 'BUYER' }, select: { id: true, status: true }, orderBy: { createdAt: 'desc' } },
                },
            }),
            this.prisma.signingDocument.groupBy({
                by: ['status'],
                where: { party: 'SELLER', status: { in: ['PENDING', 'SIGNING'] } },
                _count: { _all: true },
            }),
        ])
        const customers = await this.customerNames(rows.map((r) => r.customerPartyId))
        // Tiến độ khách ký theo bộ lọc hiện tại (bỏ lọc trạng thái khách ký): đã nhận x / tổng.
        const buyerSummary =
            query.tab === 'signed'
                ? await (async () => {
                      const base = this.listWhere({ ...query, buyer: undefined })
                      const [all, signed, review] = await Promise.all([
                          this.prisma.signingDocument.count({ where: base }),
                          this.prisma.signingDocument.count({ where: { AND: [base, this.listWhere({ tab: 'signed', buyer: 'signed' })] } }),
                          this.prisma.signingDocument.count({ where: { AND: [base, this.listWhere({ tab: 'signed', buyer: 'review' })] } }),
                      ])
                      return { total: all, signed, review }
                  })()
                : null
        return {
            total,
            buyerSummary,
            pendingCount: counts.reduce((sum, c) => sum + c._count._all, 0),
            signingCount: counts.find((c) => c.status === 'SIGNING')?._count._all ?? 0,
            items: rows.map(({ children, ...row }) => ({
                ...row,
                typeLabel: this.providers.get(row.sourceType)?.label ?? (row.sourceType === UPLOAD_TYPE ? UPLOAD_LABEL : row.sourceType),
                customer: row.customerPartyId ? (customers.get(row.customerPartyId) ?? null) : null,
                buyerStatus: children[0]?.status ?? null,
            })),
        }
    }

    /** Ghi nhận đã tải file / ZIP để gửi khách (chỉ bản công ty ký). */
    async markSent(ids: string[]) {
        if (!ids.length) return
        await this.prisma.signingDocument.updateMany({ where: { id: { in: ids }, party: 'SELLER', status: 'SIGNED' }, data: { sentAt: new Date() } })
    }

    /** Mọi bản ký của một chứng từ (bên bán + khách) — cho hộp thoại ký số trên màn nghiệp vụ. */
    async forSource(sourceType: string, sourceKey: string) {
        await this.recoverStuck()
        return this.prisma.signingDocument.findMany({
            where: { sourceType, sourceKey, OR: [{ party: 'SELLER', status: { in: ['PENDING', 'SIGNING', 'SIGNED'] } }, { party: 'BUYER' }] },
            orderBy: { createdAt: 'desc' },
            take: 60,
            select: { ...signingMetadata, params: true, signingCertificate: { select: { label: true } } },
        })
    }

    async cancel(ids: string[], userId: string) {
        const result = await this.prisma.signingDocument.updateMany({
            where: { id: { in: ids }, party: 'SELLER', status: 'PENDING' },
            data: { status: 'CANCELLED', cancelledById: userId, cancelledAt: new Date() },
        })
        return { cancelled: result.count }
    }

    /** PDF chờ ký (dựng lại theo nội dung hiện tại, có ô ký) để xem trước khi ký. */
    async preview(id: string) {
        const row = await this.prisma.signingDocument.findUnique({ where: { id }, select: { sourceType: true, params: true } })
        if (!row?.params) throw new NotFoundException('SIGNING_DOCUMENT_NOT_FOUND')
        const doc = await this.provider(row.sourceType).resolve(row.params as Record<string, unknown>)
        return { buffer: await doc.render(), fileName: `${driveSafe(doc.documentNo)}_KS_xem-truoc.pdf` }
    }

    /** PDF đã ký (bên bán hoặc bản khách gửi) — tải từ Drive, đối chiếu mã băm. */
    async signedFile(id: string) {
        const row = await this.prisma.signingDocument.findUnique({
            where: { id },
            select: { storageKey: true, driveFileId: true, signedHash: true, fileName: true, sourceType: true, sourceKey: true },
        })
        if ((!row?.storageKey && !row?.driveFileId) || !row.signedHash) throw new NotFoundException('SIGNED_PDF_NOT_FOUND')
        return { ...row, buffer: await this.storage.read(row), fileName: row.fileName ?? `${id}.pdf` }
    }

    /** Nén các bản đã ký, mỗi khách một thư mục — để gửi Zalo bằng tay. */
    async zip(ids: string[]) {
        const rows = await this.prisma.signingDocument.findMany({
            where: { id: { in: ids }, signedHash: { not: null }, OR: [{ storageKey: { not: null } }, { driveFileId: { not: null } }] },
            select: { id: true, storageKey: true, driveFileId: true, signedHash: true, fileName: true, customerPartyId: true },
        })
        if (!rows.length) throw new BadRequestException({ code: 'ZIP_EMPTY', message: 'Chọn ít nhất một bản đã ký.' })
        const customers = await this.customerNames(rows.map((r) => r.customerPartyId))
        const files: { name: string; buffer: Buffer }[] = []
        for (const row of rows) {
            const customer = row.customerPartyId ? customers.get(row.customerPartyId) : null
            const folder = driveSafe(customer?.code ?? 'KHAC')
            files.push({ name: `${folder}/${row.fileName ?? `${row.id}.pdf`}`, buffer: await this.storage.read(row) })
        }
        const archive = archiver('zip', { zlib: { level: 6 } })
        const out = new PassThrough()
        archive.pipe(out)
        for (const file of files) archive.append(file.buffer, { name: file.name })
        void archive.finalize()
        return { stream: out, fileName: `ky-so-${vnStamp(new Date())}.zip` }
    }

    // ---------- Ký ----------

    /**
     * Ký các chứng từ đang chờ. Kiểm tra chứng thư & quyền trước, nhận các dòng (PENDING → SIGNING) rồi
     * ký lần lượt. Ít chứng từ thì chờ ký xong mới trả về; nhiều thì chạy nền, màn hình tự cập nhật.
     */
    async sign(input: { ids: string[]; certificateId: string; userId: string; otpCode?: string; wait?: boolean }) {
        const { environment, cert } = await this.signingCertificate(input.certificateId, input.userId)
        await this.recoverStuck()
        const claimed = await this.prisma.signingDocument.updateManyAndReturn({
            where: { id: { in: input.ids }, party: 'SELLER', status: 'PENDING' },
            data: { status: 'SIGNING', startedAt: new Date(), error: null },
            select: { id: true },
        })
        if (!claimed.length) {
            throw new ConflictException({ code: 'NOTHING_TO_SIGN', message: 'Các chứng từ đã chọn không còn chờ ký (đã ký hoặc đang được ký).' })
        }
        const run = async () => {
            const results: { id: string; ok: boolean; error?: string }[] = []
            for (const { id } of claimed) results.push(await this.signOne(id, environment, cert, input.userId, input.otpCode))
            return results
        }
        if (input.wait && claimed.length <= SIGN_NOW_LIMIT) {
            const results = await run()
            const failed = results.filter((r) => !r.ok)
            if (failed.length === results.length) throw new BadRequestException({ code: 'DOCUMENT_SIGN_FAILED', message: failed[0].error })
            return { started: claimed.length, background: false, results }
        }
        // Nhiều chứng từ: worker ký song song (tiến trình riêng, máy chủ web khởi động lại không ảnh hưởng).
        // Redis lỗi thì ký ngay trong tiến trình này cho khỏi kẹt.
        try {
            const queue = this.queues.getQueue(SIGNING_QUEUE)
            const startedAt = Date.now()
            await queue.addBulk(
                claimed.map(({ id }) => ({
                    name: 'sign',
                    data: { id, certificateId: input.certificateId, userId: input.userId, otpCode: input.otpCode } satisfies SigningJob,
                    opts: { jobId: `sign-${id}-${startedAt}`, removeOnComplete: true, removeOnFail: 200 },
                })),
            )
        } catch (error) {
            this.logger.warn(`Không xếp được hàng đợi ký, ký ngay trong tiến trình web: ${String(error)}`)
            void run().catch((e) => this.logger.error(`Ký hàng loạt dừng: ${String(e)}`))
        }
        return { started: claimed.length, background: true }
    }

    /** Worker: ký một chứng từ đã được nhận (SIGNING). Kiểm tra lại chứng thư vì có thể đã đổi trong lúc chờ. */
    async processJob(job: SigningJob) {
        let ctx: Awaited<ReturnType<DocumentSigningService['signingCertificate']>>
        try {
            ctx = await this.signingCertificate(job.certificateId, job.userId)
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            await this.prisma.signingDocument.updateMany({ where: { id: job.id, status: 'SIGNING' }, data: { status: 'PENDING', startedAt: null, error: message } })
            return { id: job.id, ok: false, error: message }
        }
        return this.signOne(job.id, ctx.environment, ctx.cert, job.userId, job.otpCode)
    }

    private async signingCertificate(certificateId: string, userId: string) {
        const environment = await this.settings.activeEnvironment()
        if (!environment) {
            throw new BadRequestException({ code: 'EASYSIGN_NOT_CONFIGURED', message: 'Chưa cấu hình ký số. Liên hệ quản trị.' })
        }
        const cert = await this.prisma.signingCertificate.findFirst({
            where: { id: certificateId, environment, active: true },
            include: { users: { where: { userId }, select: { userId: true } } },
        })
        if (!cert) throw new NotFoundException({ code: 'SIGNING_CERTIFICATE_NOT_FOUND', message: 'Không thấy chứng thư đang dùng.' })
        if (!cert.users.length) {
            throw new ForbiddenException({ code: 'SIGNING_CERTIFICATE_NOT_ALLOWED', message: 'Bạn không có trong danh sách được ký bằng chứng thư này.' })
        }
        if (environment === SigningEnvironment.PRODUCTION && cert.validTo.getTime() < Date.now()) {
            throw new BadRequestException({ code: 'CERTIFICATE_EXPIRED', message: `Chứng thư "${cert.label}" đã hết hạn.` })
        }
        return { environment, cert }
    }

    /** Ký một dòng đang SIGNING. Không ném lỗi: hỏng thì trả dòng về chờ ký kèm lý do. */
    private async signOne(id: string, environment: SigningEnvironment, cert: SigningCertificate, userId: string, otpCode?: string) {
        const row = await this.prisma.signingDocument.findUnique({ where: { id } })
        if (!row || row.status !== 'SIGNING' || !row.params) return { id, ok: false, error: 'Dòng không còn ở trạng thái đang ký.' }
        try {
            const provider = this.provider(row.sourceType)
            const params = row.params as Record<string, unknown>
            const doc = await provider.resolve(params)
            if (doc.blocked) throw new Error(doc.blocked)
            const duplicate = await this.prisma.signingDocument.findFirst({
                where: { sourceType: row.sourceType, sourceKey: doc.sourceKey, party: 'SELLER', status: 'SIGNED', sourceHash: doc.hash },
                select: { id: true },
            })
            if (duplicate) {
                await this.prisma.signingDocument.update({
                    where: { id },
                    data: { status: 'CANCELLED', cancelledAt: new Date(), error: 'Nội dung này đã có bản ký — bỏ khỏi hàng chờ.' },
                })
                return { id, ok: true }
            }

            const rendered = await doc.render()
            if (rendered.length > MAX_PDF_BYTES) throw new Error('PDF quá lớn để ký (tối đa 8 MB).')
            const slots = await findSignatureSlots(rendered)
            if (!slots.company) throw new Error('Mẫu in không có ô ký số.')
            // Ô ký trống cho khách phải có TRƯỚC khi công ty ký.
            const pdf = slots.buyer ? await addEmptySignatureField(rendered, slots.buyer) : rendered
            const result = await this.signAndCheck(environment, cert, pdf, doc.title, slots.company, otpCode)
            if (doc.hash !== row.sourceHash) {
                result.verification.warnings.unshift('Nội dung chứng từ đã cập nhật sau lúc tạo bản chờ ký — đã ký theo nội dung mới nhất.')
            }

            const signedAt = new Date()
            // Bản gốc vào kho VPS (nén); bản sao lên Drive do worker làm sau khi lưu xong.
            const stored = await this.storage.save(result.pdf)
            const fileName = `${driveSafe(doc.storage.baseName)}_KS_BenBanKy_${vnStamp(signedAt)}.pdf`
            await this.prisma.$transaction(
                async (tx) => {
                    if (provider.currentHash && (await provider.currentHash(tx, params)) !== doc.hash) {
                        throw new Error('Chứng từ vừa thay đổi trong lúc ký. Ký lại để dùng nội dung mới.')
                    }
                    const other = await tx.signingDocument.findFirst({
                        where: { sourceType: row.sourceType, sourceKey: doc.sourceKey, party: 'SELLER', status: 'SIGNED', sourceHash: doc.hash },
                        select: { id: true },
                    })
                    if (other) throw new Error('Nội dung này vừa được ký ở nơi khác.')
                    await tx.signingDocument.update({
                        where: { id },
                        data: {
                            status: 'SIGNED',
                            title: doc.title,
                            documentNo: doc.documentNo,
                            documentDate: doc.documentDate,
                            customerPartyId: doc.customerPartyId,
                            sourceHash: doc.hash,
                            environment,
                            unsignedHash: sha256(pdf),
                            ...stored,
                            fileName,
                            drivePath: drivePathOf(doc.storage.folder),
                            certificateId: cert.id,
                            certificate: result.certificate,
                            signerTaxCode: result.certificate.taxCode,
                            verification: result.verification as unknown as Prisma.InputJsonValue,
                            error: null,
                            completedAt: signedAt,
                        },
                    })
                },
                { timeout: 20_000 },
            )
            await this.storage.queueDriveSync(id)
            await recordAudit(this.prisma, {
                entityType: 'SIGNED_DOCUMENT',
                action: 'DOCUMENT_SIGNED',
                entityId: id,
                entityCode: doc.documentNo,
                entityName: doc.title,
                summary: `Ký "${doc.title}" bằng ${cert.label} (${commonName(result.certificate.subject)})${
                    environment === SigningEnvironment.TEST ? ' — môi trường thử' : ''
                }`,
                detail: { serial: cert.serial, warnings: result.verification.warnings },
                actorId: userId,
            })
            return { id, ok: true }
        } catch (error) {
            const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000)
            await this.prisma.signingDocument.update({ where: { id }, data: { status: 'PENDING', startedAt: null, error: message } })
            await recordAudit(this.prisma, {
                entityType: 'SIGNED_DOCUMENT',
                action: 'DOCUMENT_SIGN_FAILED',
                entityId: id,
                entityCode: row.documentNo,
                entityName: row.title,
                summary: `Ký "${row.title}" bằng ${cert.label} không thành công: ${message}`,
                actorId: userId,
            })
            return { id, ok: false, error: message }
        }
    }

    /**
     * "Tự ký file": người dùng tải một PDF bất kỳ lên, chọn ô ký trên trang, ký bằng chứng thư mình được gán.
     * Ký nối thêm nên PDF đã có chữ ký khác vẫn ký tiếp được. Lưu Drive: KY SO / TU KY / <năm> / <tháng>.
     */
    async signUploadedFile(input: {
        pdf: Buffer
        originalName: string
        slot: EasySignSlot
        certificateId: string
        userId: string
        otpCode?: string
    }) {
        const { environment, cert } = await this.signingCertificate(input.certificateId, input.userId)
        const { pdf, slot } = input
        if (pdf.length > MAX_PDF_BYTES) throw new BadRequestException({ code: 'SIGNING_PDF_TOO_LARGE', message: 'File quá lớn (tối đa 8 MB).' })
        if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new BadRequestException({ code: 'SIGNING_FILE_NOT_PDF', message: 'File không phải PDF.' })
        let pages: { width: number; height: number }[]
        try {
            const doc = await PDFDocument.load(pdf, { updateMetadata: false })
            pages = doc.getPages().map((p) => p.getSize())
        } catch {
            throw new BadRequestException({ code: 'SIGNING_PDF_UNREADABLE', message: 'Không đọc được PDF (file hỏng hoặc có mật khẩu).' })
        }
        const page = pages[slot.page - 1]
        if (!page) throw new BadRequestException({ code: 'SIGNING_PAGE_INVALID', message: `PDF chỉ có ${pages.length} trang.` })
        if (slot.x < 0 || slot.y < 0 || slot.x + slot.width > page.width + 1 || slot.y + slot.height > page.height + 1) {
            throw new BadRequestException({ code: 'SIGNING_SLOT_OUTSIDE', message: 'Ô ký nằm ngoài trang.' })
        }

        const title = input.originalName.replace(/\.pdf$/i, '').trim() || 'Tai lieu'
        let result: Awaited<ReturnType<DocumentSigningService['signAndCheck']>>
        try {
            result = await this.signAndCheck(environment, cert, pdf, title, slot, input.otpCode)
        } catch (error) {
            easySignFailure(error)
        }
        const signedAt = new Date()
        const stamp = vnStamp(signedAt)
        const stored = await this.storage.save(result.pdf)
        const row = await this.prisma.signingDocument.create({
                data: {
                    sourceType: UPLOAD_TYPE,
                    sourceKey: stored.signedHash,
                    fileName: `${driveSafe(title)}_KS_${stamp}.pdf`,
                    drivePath: drivePathOf(['KY SO', 'TU KY', stamp.slice(0, 4), stamp.slice(4, 6)]),
                    documentNo: title.slice(0, 120),
                    sourceHash: sha256(pdf),
                    title: title.slice(0, 250),
                    party: 'SELLER',
                    channel: 'EASYSIGN',
                    status: 'SIGNED',
                    environment,
                    unsignedHash: sha256(pdf),
                    ...stored,
                    originalFilename: input.originalName.slice(0, 255),
                    certificateId: cert.id,
                    certificate: result.certificate,
                    signerTaxCode: result.certificate.taxCode,
                    verification: result.verification as unknown as Prisma.InputJsonValue,
                    createdById: input.userId,
                    completedAt: signedAt,
                },
                select: signingMetadata,
            })
        await this.storage.queueDriveSync(row.id)
        await recordAudit(this.prisma, {
            entityType: 'SIGNED_DOCUMENT',
            action: 'DOCUMENT_SIGNED',
            entityId: row.id,
            entityCode: title.slice(0, 100),
            entityName: input.originalName,
            summary: `Tự ký file "${input.originalName}" bằng ${cert.label} (${commonName(result.certificate.subject)})${
                environment === SigningEnvironment.TEST ? ' — môi trường thử' : ''
            }`,
            detail: { serial: cert.serial, page: slot.page, warnings: result.verification.warnings },
            actorId: input.userId,
        })
        return row
    }

    /** Dòng kẹt ở "đang ký" quá lâu (máy chủ khởi động lại giữa chừng) → trả về chờ ký. */
    private async recoverStuck() {
        await this.prisma.signingDocument.updateMany({
            where: { party: 'SELLER', status: 'SIGNING', startedAt: { lt: new Date(Date.now() - STUCK_AFTER_MS) } },
            data: { status: 'PENDING', startedAt: null, error: 'Lần ký trước bị gián đoạn — ký lại.' },
        })
    }

    private async customerNames(ids: (string | null)[]) {
        const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))]
        if (!unique.length) return new Map<string, { id: string; code: string; name: string }>()
        const parties = await this.prisma.party.findMany({ where: { id: { in: unique } }, select: { id: true, code: true, name: true } })
        return new Map(parties.map((p) => [p.id, p]))
    }

    /** Ký thử một trang PDF mẫu bằng chứng thư — cho màn cấu hình. Không lưu gì. */
    async testSign(certificateId: string) {
        const cert = await this.prisma.signingCertificate.findUnique({ where: { id: certificateId } })
        if (!cert) throw new NotFoundException('SIGNING_CERTIFICATE_NOT_FOUND')
        const doc = await PDFDocument.create()
        const page = doc.addPage([595.28, 841.89])
        const font = await doc.embedFont(StandardFonts.Helvetica)
        page.drawText('TPOIL - TAI LIEU KY THU', { x: 60, y: 760, size: 18, font })
        page.drawText(`Chung thu: ${cert.label.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, '')}`, {
            x: 60,
            y: 730,
            size: 11,
            font,
        })
        page.drawText(`Thoi diem: ${new Date().toISOString()}`, { x: 60, y: 712, size: 11, font })
        const slot = { page: 1, x: 330, y: 560, width: 210, height: 72 }
        page.drawRectangle({ x: slot.x, y: slot.y, width: slot.width, height: slot.height, borderWidth: 0.5, borderColor: rgb(0.7, 0.7, 0.7) })
        const pdf = Buffer.from(await doc.save({ useObjectStreams: false }))
        try {
            const result = await this.signAndCheck(cert.environment, cert, pdf, 'Ky thu', slot)
            return { pdf: result.pdf, verification: result.verification }
        } catch (error) {
            easySignFailure(error)
        }
    }

    private async signAndCheck(
        environment: SigningEnvironment,
        cert: SigningCertificate,
        pdf: Buffer,
        title: string,
        slot: EasySignSlot,
        otpCode?: string,
    ) {
        const conn = await this.settings.connection(environment)
        const token = this.settings.certificateToken(cert)
        const image = cert.templateId ? await this.easySign.templateImage(conn, token, cert.templateId) : null
        const signed = await this.easySign.signPdf(conn, { pdf, name: `${driveSafe(title)}.pdf`, slot, image }, token, otpCode)
        const certificate = checkSignedPdf(pdf, signed, cert.serial)
        const verification = await this.verify(conn, environment, signed)
        return { pdf: signed, certificate, verification }
    }

    /**
     * Toàn vẹn đã được tự kiểm tra (checkSignedPdf). EasySign kiểm tra thêm trạng thái chứng thư
     * (hiệu lực, thu hồi). Môi trường thật: chứng thư hết hạn/thu hồi là chặn; môi trường thử chỉ cảnh báo
     * (chứng thư demo của EasySign đã hết hạn từ 19/04/2026).
     *
     * EasySign báo `integrity: false` cả với chữ ký của chính nó trên bản demo — có thể do DigestInfo
     * thiếu NULL — nên cờ này chỉ là cảnh báo, không chặn.
     */
    private async verify(conn: EasySignConnection, environment: SigningEnvironment, signed: Buffer): Promise<SigningVerification> {
        const warnings: string[] = []
        let checks: EasySignSignatureCheck[] = []
        let error: string | null = null
        try {
            checks = await this.easySign.verifyPdf(conn, signed)
        } catch (e) {
            error = e instanceof Error ? e.message : 'Không gọi được EasySign kiểm tra.'
        }
        const last = checks.at(-1)
        const certCheck = last?.certificateVfDTOs?.[0]
        if (!last || !certCheck) {
            const message = error ?? 'EasySign không trả kết quả kiểm tra chữ ký.'
            if (environment === SigningEnvironment.PRODUCTION) throw new Error(message)
            warnings.push(message)
            return { local: { ok: true }, easySign: { available: false, error: message }, warnings }
        }
        const problems: string[] = []
        if (certCheck.currentStatus !== 'VALID')
            problems.push(`chứng thư ${certCheck.currentStatus === 'EXPIRED' ? 'đã hết hạn' : `trạng thái ${certCheck.currentStatus}`}`)
        if (certCheck.revocationStatus === 'REVOKED') problems.push('chứng thư đã bị thu hồi')
        if (!last.coverWholeDocument) problems.push('chữ ký không phủ toàn bộ tài liệu')
        if (problems.length && environment === SigningEnvironment.PRODUCTION) {
            throw new Error(`EasySign kiểm tra không đạt: ${problems.join(', ')}.`)
        }
        warnings.push(...problems.map((p) => `EasySign: ${p}`))
        if (!last.integrity) warnings.push('EasySign báo chưa xác nhận toàn vẹn (hệ thống đã tự kiểm tra: toàn vẹn).')
        if (certCheck.revocationStatus !== 'GOOD' && certCheck.revocationStatus !== 'REVOKED') {
            warnings.push(`EasySign chưa kiểm tra được thu hồi (${certCheck.revocationStatus}).`)
        }
        return {
            local: { ok: true },
            easySign: {
                available: true,
                integrity: last.integrity,
                coverWholeDocument: last.coverWholeDocument,
                currentStatus: certCheck.currentStatus,
                revocationStatus: certCheck.revocationStatus,
                signTimeStatus: certCheck.signTimeStatus,
                easyCACert: certCheck.easyCACert,
                signTime: last.signTime,
            },
            warnings,
        }
    }
}
