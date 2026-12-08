import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, brotliDecompress, constants as zlib } from 'node:zlib'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { GoogleDriveService } from 'src/infra/google-drive/google-drive.service'
import { sha256 } from './pdf-signature-check'

const compress = promisify(brotliCompress)
const decompress = promisify(brotliDecompress)

export const DRIVE_SYNC_QUEUE = 'signing-drive-sync'

export type SigningFileLocation = {
    /** VD ['BAN HANG', 'KH0012', 'DON HANG', '2026', '11']. */
    folder: string[]
    fileName: string
}

export type StoredSigningFile = { storageKey: string; signedHash: string; fileSize: number }

/** "/" trong số đơn / mã khách sẽ thành thư mục con — thay bằng "-". */
export const drivePathOf = (folder: string[]) => folder.map((part) => part.replace(/[\\/]+/g, '-').trim() || 'KHONG_MA').join('/')

/**
 * Kho file ký số.
 *
 * Bản gốc lưu trên VPS — thư mục riêng tư `storage/signing` (Docker: /srv/tpoil/storage, nằm trong bản sao lưu
 * mã hóa hằng đêm):
 * - mỗi file đặt tên theo mã băm, nén brotli (phần đệm số 0 của ô chữ ký nén gần hết), ghi một lần, không sửa;
 * - bản khách ký = bản công ty ký + phần nối thêm → chỉ lưu phần nối thêm, đọc ra thì ghép lại;
 * - đọc ra luôn đối chiếu mã băm với DB.
 *
 * Google Drive là bản sao để nhân viên tra (BAN HANG / <mã khách> / <loại> / <năm> / <tháng>), worker đẩy lên sau, lỗi thì tự thử lại — việc ký không
 * phải chờ Drive.
 */
@Injectable()
export class SigningStorageService {
    private readonly logger = new Logger(SigningStorageService.name)
    private readonly root = process.env.SIGNING_STORAGE_DIR || join(process.cwd(), 'storage', 'signing')
    private readonly folderCache = new Map<string, string>()

    constructor(
        private readonly prisma: PrismaService,
        private readonly drive: GoogleDriveService,
        private readonly queues: QueueFactory,
    ) {}

    /**
     * Lưu bản gốc. `base`: bản mà file này nối tiếp (bản công ty ký) — có thì chỉ lưu phần nối thêm.
     * Nơi gọi phải chắc file bắt đầu đúng bằng `base` (bản khách ký đã kiểm tra bằng mã băm phần đầu).
     */
    async save(pdf: Buffer, base?: { storageKey: string | null; signedHash: string | null; fileSize: number | null }): Promise<StoredSigningFile> {
        const hash = sha256(pdf)
        const baseHash = base?.storageKey?.startsWith('blob:') ? base.storageKey.slice(5) : null
        if (baseHash && base?.fileSize && base.signedHash === baseHash && pdf.length > base.fileSize) {
            await this.write(this.path(hash, 'delta'), pdf.subarray(base.fileSize))
            return { storageKey: `delta:${baseHash}:${hash}`, signedHash: hash, fileSize: pdf.length }
        }
        await this.write(this.path(hash, 'blob'), pdf)
        return { storageKey: `blob:${hash}`, signedHash: hash, fileSize: pdf.length }
    }

    /** Đọc bản gốc (kho VPS; bản cũ chỉ có trên Drive thì đọc từ Drive) và đối chiếu mã băm. */
    async read(file: { storageKey: string | null; driveFileId: string | null; signedHash: string | null }): Promise<Buffer> {
        if (!file.signedHash) throw new NotFoundException('SIGNED_PDF_NOT_FOUND')
        let buffer: Buffer
        try {
            buffer = file.storageKey ? await this.load(file.storageKey) : await this.download(file.driveFileId)
        } catch (error) {
            this.logger.warn(`Không đọc được file ký số ${file.storageKey ?? file.driveFileId}: ${String(error)}`)
            throw new NotFoundException({ code: 'SIGNED_FILE_MISSING', message: 'Không đọc được file đã ký trong kho lưu trữ.' })
        }
        if (sha256(buffer) !== file.signedHash) {
            this.logger.error(`File ký số ${file.storageKey ?? file.driveFileId} không khớp mã băm đã lưu`)
            throw new ConflictException({ code: 'SIGNED_FILE_TAMPERED', message: 'File đã ký bị thay đổi so với lúc ký. Báo quản trị kiểm tra.' })
        }
        return buffer
    }

    // ---------- Bản sao Drive ----------

    /** Xếp việc đẩy bản sao lên Drive (worker làm). Redis lỗi thì để lần quét định kỳ của worker nhặt lại. */
    async queueDriveSync(documentId: string) {
        try {
            await this.queues.getQueue(DRIVE_SYNC_QUEUE).add(
                'sync',
                { id: documentId },
                { jobId: `drive-${documentId}`, attempts: 8, backoff: { type: 'exponential', delay: 30_000 }, removeOnComplete: true, removeOnFail: 200 },
            )
        } catch (error) {
            this.logger.warn(`Chưa xếp được việc đẩy Drive cho ${documentId}: ${String(error)}`)
        }
    }

    /** Worker: đẩy một bản ký lên Drive. Lỗi thì ghi lại rồi ném để hàng đợi thử lại. */
    async syncToDrive(documentId: string) {
        const row = await this.prisma.signingDocument.findUnique({
            where: { id: documentId },
            select: { storageKey: true, driveFileId: true, signedHash: true, drivePath: true, fileName: true, driveSyncedAt: true },
        })
        if (!row?.storageKey || row.driveSyncedAt || !row.drivePath) return
        try {
            const pdf = await this.read(row)
            // drivePath là đường dẫn đầy đủ dưới thư mục gốc Drive (VD BAN HANG/KH01/DON HANG/2026/11).
            const folderId = await this.folder(row.drivePath.split('/'))
            const uploaded = await this.drive.uploadPdf({ parentId: folderId, buffer: pdf, fileName: row.fileName ?? `${row.signedHash}.pdf` })
            await this.prisma.signingDocument.update({
                where: { id: documentId },
                data: { driveFileId: uploaded.fileId, driveFolderId: folderId, driveSyncedAt: new Date(), driveError: null },
            })
        } catch (error) {
            await this.prisma.signingDocument.update({ where: { id: documentId }, data: { driveError: String(error).slice(0, 500) } })
            throw error
        }
    }

    /** Bản đã ký mà chưa lên Drive (quá 2 phút) — worker quét định kỳ và xếp lại. */
    async pendingDriveSync(limit = 200) {
        const rows = await this.prisma.signingDocument.findMany({
            where: { storageKey: { not: null }, driveSyncedAt: null, createdAt: { lt: new Date(Date.now() - 2 * 60_000) } },
            orderBy: { createdAt: 'asc' },
            take: limit,
            select: { id: true },
        })
        return rows.map((r) => r.id)
    }

    // ---------- Nội bộ ----------

    private path(hash: string, kind: 'blob' | 'delta') {
        return join(this.root, hash.slice(0, 2), `${hash}.${kind === 'blob' ? 'pdf' : 'delta'}.br`)
    }

    private async write(path: string, data: Buffer) {
        // Đặt tên theo mã băm: đã có là đúng nội dung đó, không ghi lại.
        if (await fs.stat(path).then(() => true, () => false)) return
        await fs.mkdir(join(path, '..'), { recursive: true })
        const packed = await compress(data, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: data.length } })
        // Ghi file tạm rồi đổi tên: không bao giờ để lại file dở dang.
        const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
        await fs.writeFile(tmp, packed, { mode: 0o444 })
        await fs.rename(tmp, path)
    }

    private async load(storageKey: string): Promise<Buffer> {
        const [kind, first, second] = storageKey.split(':')
        if (kind === 'blob') return decompress(await fs.readFile(this.path(first, 'blob')))
        if (kind === 'delta') {
            const [base, tail] = await Promise.all([fs.readFile(this.path(first, 'blob')), fs.readFile(this.path(second, 'delta'))])
            return Buffer.concat([await decompress(base), await decompress(tail)])
        }
        throw new Error(`storageKey không hợp lệ: ${storageKey}`)
    }

    private async download(driveFileId: string | null) {
        if (!driveFileId) throw new Error('Không có file')
        const { stream } = await this.drive.downloadAsStream(driveFileId)
        const chunks: Buffer[] = []
        for await (const chunk of stream as AsyncIterable<Buffer | string>) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        return Buffer.concat(chunks)
    }

    private async folder(parts: string[]) {
        const key = parts.join('/')
        const cached = this.folderCache.get(key)
        if (cached) return cached
        const id = await this.drive.ensureFolderPath(key)
        this.folderCache.set(key, id)
        return id
    }
}

/** Giờ VN dạng yyyymmdd_HHmm cho tên file. */
export function vnStamp(at: Date) {
    const iso = new Date(at.getTime() + 7 * 3600 * 1000).toISOString()
    return `${iso.slice(0, 10).replace(/-/g, '')}_${iso.slice(11, 16).replace(':', '')}`
}

/** Chuỗi an toàn cho tên thư mục/file (bỏ dấu, ký tự lạ). */
export function driveSafe(value: string) {
    return (
        value
            .normalize('NFD')
            .replace(/[̀-ͯ]/g, '')
            .replace(/đ/g, 'd')
            .replace(/Đ/g, 'D')
            .replace(/[^A-Za-z0-9._-]+/g, '')
            .slice(0, 60) || 'KHONG_MA'
    )
}
