import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { GoogleDriveService } from 'src/infra/google-drive/google-drive.service'
import { sha256 } from './pdf-signature-check'
import { drivePathOf, SigningStorageService } from './signing-storage.service'

const fixture = (name: string) => readFileSync(join(__dirname, '__fixtures__', name))
const seller = fixture('easysign-demo-signed.pdf')
const buyer = fixture('easysign-demo-buyer-signed.pdf')

/** Mọi file (đệ quy) trong thư mục kho: đường dẫn → dung lượng. */
function files(dir: string): Record<string, number> {
    const out: Record<string, number> = {}
    for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) Object.assign(out, files(path))
        else out[path] = statSync(path).size
    }
    return out
}

describe('SigningStorageService (kho VPS)', () => {
    let root: string
    const db = { signingDocument: { findUnique: jest.fn(), update: jest.fn(), findMany: jest.fn() } }
    const drive = { uploadPdf: jest.fn(), ensureFolderPath: jest.fn(), downloadAsStream: jest.fn() }
    const queue = { add: jest.fn() }
    const queues = { getQueue: jest.fn(() => queue) }
    let storage: SigningStorageService

    beforeEach(() => {
        jest.resetAllMocks()
        queues.getQueue.mockReturnValue(queue)
        root = mkdtempSync(join(tmpdir(), 'signing-'))
        process.env.SIGNING_STORAGE_DIR = root
        storage = new SigningStorageService(db as unknown as PrismaService, drive as unknown as GoogleDriveService, queues as unknown as QueueFactory)
    })
    afterEach(() => {
        delete process.env.SIGNING_STORAGE_DIR
        // File ghi chỉ đọc (0444): mở quyền lại để xóa được trên Windows.
        for (const path of Object.keys(files(root))) chmodSync(path, 0o644)
        rmSync(root, { recursive: true, force: true })
    })

    it('stores a compressed copy named by hash and reads back the exact bytes', async () => {
        const stored = await storage.save(seller)
        expect(stored).toEqual({ storageKey: `blob:${sha256(seller)}`, signedHash: sha256(seller), fileSize: seller.length })
        const [, size] = Object.entries(files(root))[0]
        // Ô chữ ký đệm số 0 nén gần hết → file trên đĩa nhẹ hơn rõ.
        expect(size).toBeLessThan(seller.length * 0.6)
        expect((await storage.read({ ...stored, driveFileId: null })).equals(seller)).toBe(true)
    })

    it('stores only what the customer appended and rebuilds the full file', async () => {
        const base = await storage.save(seller)
        const stored = await storage.save(buyer, base)
        expect(stored.storageKey).toBe(`delta:${sha256(seller)}:${sha256(buyer)}`)
        const deltaFile = Object.entries(files(root)).find(([path]) => path.endsWith('.delta.br'))!
        expect(deltaFile[1]).toBeLessThan((buyer.length - seller.length) * 0.6)
        expect((await storage.read({ ...stored, driveFileId: null })).equals(buyer)).toBe(true)
    })

    it('keeps a full copy when the base is not in the local store', async () => {
        const stored = await storage.save(buyer, { storageKey: null, signedHash: sha256(seller), fileSize: seller.length })
        expect(stored.storageKey).toBe(`blob:${sha256(buyer)}`)
    })

    it('writes each content once', async () => {
        await storage.save(seller)
        await storage.save(seller)
        expect(Object.keys(files(root))).toHaveLength(1)
    })

    it('refuses a file that no longer matches its hash', async () => {
        const stored = await storage.save(seller)
        const [path] = Object.keys(files(root))
        chmodSync(path, 0o644)
        writeFileSync(path, readFileSync(path).subarray(0, 100))
        await expect(storage.read({ ...stored, driveFileId: null })).rejects.toThrow()
        await expect(storage.read({ ...stored, signedHash: 'f'.repeat(64), driveFileId: null })).rejects.toThrow()
    })

    it('copies a signed file to Drive in its folder and records it', async () => {
        const stored = await storage.save(seller)
        db.signingDocument.findUnique.mockResolvedValue({ ...stored, driveFileId: null, drivePath: 'BAN HANG/KH01/DON HANG/2026/11', fileName: 'BH001_KS_BenBanKy.pdf', driveSyncedAt: null })
        drive.ensureFolderPath.mockResolvedValue('folder-1')
        drive.uploadPdf.mockResolvedValue({ fileId: 'drive-1', fileName: 'BH001_KS_BenBanKy.pdf' })
        await storage.syncToDrive('doc-1')
        expect(drive.ensureFolderPath).toHaveBeenCalledWith('BAN HANG/KH01/DON HANG/2026/11')
        expect(drive.uploadPdf.mock.calls[0][0].buffer.equals(seller)).toBe(true)
        expect(db.signingDocument.update.mock.calls[0][0].data).toMatchObject({ driveFileId: 'drive-1', driveFolderId: 'folder-1', driveError: null })
    })

    it('records the Drive error and lets the queue retry', async () => {
        const stored = await storage.save(seller)
        db.signingDocument.findUnique.mockResolvedValue({ ...stored, driveFileId: null, drivePath: 'KY SO/TU KY/2026/12', fileName: 'a.pdf', driveSyncedAt: null })
        drive.ensureFolderPath.mockRejectedValue(new Error('Rate limit exceeded'))
        await expect(storage.syncToDrive('doc-1')).rejects.toThrow('Rate limit')
        expect(db.signingDocument.update.mock.calls[0][0].data.driveError).toContain('Rate limit')
    })

    it('turns "/" in folder names into "-"', () => {
        expect(drivePathOf(['DON DAT HANG', '2026', 'KH/01', 'BH/001'])).toBe('DON DAT HANG/2026/KH-01/BH-001')
    })
})
