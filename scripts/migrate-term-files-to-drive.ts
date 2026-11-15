/**
 * Chuyển file hồ sơ TERM cũ đang nằm trên ổ đĩa backend (uploads/term-dossier, uploads/term-receipts)
 * lên Google Drive theo cấu trúc mới:
 *   MUA HANG TERM / <năm đơn> / <mã NCC> / <mã hồ sơ> / <mã hồ sơ>_<số mục>_<tên mục>_<ngày>[_n].<đuôi>
 * rồi cập nhật đường dẫn trong database. File trên ổ đĩa giữ nguyên (xóa tay sau khi kiểm tra).
 * Idempotent: file nào đã ở Drive (đường dẫn /api/uploads/files/...) thì bỏ qua.
 *
 *   npx ts-node -r tsconfig-paths/register -r dotenv/config scripts/migrate-term-files-to-drive.ts
 *   npx ts-node -r tsconfig-paths/register -r dotenv/config scripts/migrate-term-files-to-drive.ts --apply
 *
 * Không có --apply thì chỉ liệt kê việc sẽ làm, không tải gì lên.
 */
import { PrismaClient } from '@prisma/client'
import * as fs from 'fs'
import { join } from 'path'
import { auth as driveAuth, drive as createDrive } from 'googleapis/build/src/apis/drive'
import { readGoogleDriveOptions } from '../src/infra/google-drive/gdrive.env'
import { GoogleDriveService } from '../src/infra/google-drive/google-drive.service'
import { DocumentStorageService } from '../src/modules/uploads/document-storage.service'
import { UploadService } from '../src/modules/uploads/uploads.service'
import { defaultUploadConfig } from '../src/modules/uploads/config'
import { PurchaseTermFilesService, termFileName } from '../src/modules/purchases/purchase-term/purchase-term-files.service'

const apply = process.argv.includes('--apply')
const prisma = new PrismaClient()
const uploadRoot = join(process.cwd(), 'uploads')

function makeFilesService() {
    const opts = readGoogleDriveOptions()
    const client = createDrive({
        version: 'v3',
        auth: new driveAuth.JWT({ email: opts.credentials.client_email, key: opts.credentials.private_key, scopes: ['https://www.googleapis.com/auth/drive'] }),
    })
    const drive = new GoogleDriveService(opts, client)
    return new PurchaseTermFilesService(prisma as any, drive, new DocumentStorageService(drive), new UploadService(defaultUploadConfig() as any))
}

type Job = { kind: 'dossier' | 'receipt'; id: string; orderId: string; itemNo: number; seq: number; at: Date; url: string; name: string; mime: string | null; extra?: string }

async function main() {
    const dossier = await prisma.purchaseTermDossierFile.findMany({
        where: { fileUrl: { startsWith: '/static/' } },
        orderBy: { createdAt: 'asc' },
    })
    const receipts = await prisma.goodsReceipt.findMany({
        where: { sourceFileUrl: { startsWith: '/static/' }, purchaseOrder: { bizType: 'TERM' } },
        select: { id: true, purchaseOrderId: true, receiptNo: true, sourceFileUrl: true, sourceFileName: true, sourceFileMimeType: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
    })

    const counter = new Map<string, number>()
    const next = (key: string) => {
        const n = (counter.get(key) ?? 0) + 1
        counter.set(key, n)
        return n
    }
    const jobs: Job[] = [
        ...dossier.map((f) => ({ kind: 'dossier' as const, id: f.id, orderId: f.purchaseOrderId, itemNo: f.itemNo, seq: next(`${f.purchaseOrderId}:${f.itemNo}`), at: f.createdAt, url: f.fileUrl, name: f.fileName, mime: f.mimeType })),
        ...receipts.map((r) => ({ kind: 'receipt' as const, id: r.id, orderId: r.purchaseOrderId!, itemNo: 10, seq: next(`${r.purchaseOrderId}:r10`), at: r.createdAt, url: r.sourceFileUrl!, name: r.sourceFileName || 'chung-tu.pdf', mime: r.sourceFileMimeType })),
    ]
    console.log(`${dossier.length} file hồ sơ + ${receipts.length} file phiếu giao nhận cần chuyển.`)

    const files = apply ? makeFilesService() : null
    const orders = new Map<string, { orderNo: string; orderDate: Date; supplierCode: string }>()
    let done = 0
    const problems: string[] = []
    for (const job of jobs) {
        let order = orders.get(job.orderId)
        if (!order) {
            const o = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: job.orderId }, select: { orderNo: true, orderDate: true, supplier: { select: { code: true } } } })
            order = { orderNo: o.orderNo, orderDate: o.orderDate, supplierCode: o.supplier?.code?.trim() || o.orderNo.match(/^TE\d+-(.+)$/i)?.[1] || 'KHAC' }
            orders.set(job.orderId, order)
        }
        const localPath = join(uploadRoot, job.url.replace(/^\/static\//, ''))
        const target = termFileName({ orderNo: order.orderNo, itemNo: job.itemNo, originalName: job.name, at: job.at, seq: job.seq })
        const folder = `MUA HANG TERM/${new Date(order.orderDate.getTime() + 7 * 3600e3).getUTCFullYear()}/${order.supplierCode}/${order.orderNo}`
        if (!fs.existsSync(localPath)) {
            problems.push(`Thiếu file trên ổ đĩa: ${job.url} (${job.kind} ${job.id})`)
            continue
        }
        console.log(`${apply ? 'Chuyển' : 'Sẽ chuyển'}: ${job.url} → ${folder}/${target}`)
        if (!files) continue
        try {
            const saved = await files.upload(
                order,
                // upload() đọc tên gốc theo kiểu multer (latin1), nên mã hóa lại cho khớp.
                { buffer: fs.readFileSync(localPath), originalname: Buffer.from(job.name, 'utf8').toString('latin1'), mimetype: job.mime || 'application/pdf', size: fs.statSync(localPath).size } as Express.Multer.File,
                { itemNo: job.itemNo, seq: job.seq, at: job.at },
            )
            if (job.kind === 'dossier') await prisma.purchaseTermDossierFile.update({ where: { id: job.id }, data: { fileUrl: saved.url } })
            else await prisma.goodsReceipt.update({ where: { id: job.id }, data: { sourceFileUrl: saved.url } })
            done++
        } catch (error: any) {
            problems.push(`Lỗi ${job.url}: ${error?.response?.message ?? error?.message ?? error}`)
        }
    }
    if (apply) console.log(`Đã chuyển ${done}/${jobs.length} file.`)
    if (problems.length) console.log(`\nCần xem lại:\n- ${problems.join('\n- ')}`)
    if (!apply) console.log('\nChạy lại với --apply để chuyển thật.')
}

main()
    .catch((error) => {
        console.error(error)
        process.exitCode = 1
    })
    .finally(() => prisma.$disconnect())
