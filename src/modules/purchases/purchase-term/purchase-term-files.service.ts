import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import * as crypto from 'crypto'
import { extname } from 'path'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { GoogleDriveService } from 'src/infra/google-drive/google-drive.service'
import { DocumentStorageService } from 'src/modules/uploads/document-storage.service'
import { UploadService } from 'src/modules/uploads/uploads.service'

/** Tên ngắn (không dấu) của 17 mục hồ sơ, dùng trong tên file. */
export const TERM_DOSSIER_SLUGS: Record<number, string> = {
    1: 'PhuLucHD',
    2: 'BangGiaTamTinhL1',
    3: 'BaoLanhLC',
    4: 'DonDatHang',
    5: 'UNC',
    6: 'BBBanGiaoBill',
    7: 'BangGiaTamTinhL2',
    8: 'HoaDonL1',
    9: 'KiemDinh',
    10: 'BBGiaoNhanKho',
    11: 'BBGiaoNhanNCC',
    12: 'BangGiaChinhThuc',
    13: 'BBDieuChinhHD',
    14: 'HoaDonDieuChinh',
    15: 'BBQuyetToan',
    16: 'DeNghiNCC',
    17: 'TienChot',
}

/** PDF, Word, Excel, ảnh. */
const ALLOWED_MIME = new Set([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
])

const ROOT_FOLDER = 'MUA HANG TERM'

type OrderInfo = { orderNo: string; orderDate: Date; supplierCode: string }

/** Ngày theo giờ VN dạng yyyymmdd. */
const vnDay = (d: Date) => new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '')

/**
 * Tên file trong thư mục hồ sơ: <mã hồ sơ>_<số mục>_<tên mục>[_<ghi thêm>]_<ngày>[_n].<đuôi>
 * VD: TE2026110002_01_PhuLucHD_20261109.pdf, TE2026110002_10_BBGiaoNhanKho_20261109_2.pdf
 */
export function termFileName(args: { orderNo: string; itemNo: number; originalName: string; at: Date; seq: number; extra?: string; slugs?: Record<number, string> }) {
    const prefix = args.orderNo.split('-')[0] || args.orderNo
    const ext = (extname(args.originalName || '') || '').toLowerCase()
    const slugs = args.slugs ?? TERM_DOSSIER_SLUGS
    const parts = [prefix, String(args.itemNo).padStart(2, '0'), slugs[args.itemNo] ?? `Muc${args.itemNo}`]
    if (args.extra) parts.push(args.extra.replace(/[^A-Za-z0-9]+/g, ''))
    parts.push(vnDay(args.at))
    if (args.seq > 1) parts.push(String(args.seq))
    return `${parts.join('_')}${ext}`
}

/**
 * Lưu file hồ sơ TERM lên Google Drive: MUA HANG TERM / <năm đơn> / <mã NCC> / <mã hồ sơ> / file.
 * Mỗi hồ sơ một thư mục, file để chung, tên file đặt lại theo termFileName.
 * Xem file qua /api/uploads/files/:id (phải đăng nhập). Xóa thì vào thùng rác Drive (khôi phục được 30 ngày).
 */
@Injectable()
export class PurchaseTermFilesService {
    private readonly folderCache = new Map<string, string>()
    /** Thư mục gốc trên Drive và tên ngắn các mục; luồng khác (mua TM lô) kế thừa và đổi hai giá trị này. */
    protected readonly rootFolder: string = ROOT_FOLDER
    protected readonly slugs: Record<number, string> = TERM_DOSSIER_SLUGS

    constructor(
        private readonly prisma: PrismaService,
        private readonly drive: GoogleDriveService,
        private readonly documents: DocumentStorageService,
        private readonly local: UploadService,
    ) {}

    assertAllowed(file: Express.Multer.File) {
        if (!file?.buffer?.length) throw new BadRequestException({ code: 'FILE_REQUIRED', message: 'File rỗng.' })
        if (!ALLOWED_MIME.has(file.mimetype)) {
            throw new BadRequestException({ code: 'TERM_FILE_TYPE_NOT_ALLOWED', message: `Không nhận loại file này (${file.originalname}). Chỉ nhận PDF, Word, Excel, ảnh.` })
        }
    }

    checksum(buffer: Buffer) {
        return crypto.createHash('sha256').update(buffer).digest('hex')
    }

    async orderInfo(purchaseOrderId: string): Promise<OrderInfo> {
        const order = await this.prisma.purchaseOrder.findUnique({
            where: { id: purchaseOrderId },
            select: { orderNo: true, orderDate: true, supplier: { select: { code: true } } },
        })
        if (!order) throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
        const fromNo = order.orderNo.match(/^TE\d+-(.+)$/i)?.[1]
        return { orderNo: order.orderNo, orderDate: order.orderDate, supplierCode: order.supplier?.code?.trim() || fromNo || 'KHAC' }
    }

    folderPath(info: OrderInfo) {
        return `${this.rootFolder}/${vnDay(info.orderDate).slice(0, 4)}/${info.supplierCode}/${info.orderNo}`
    }

    private async folderId(info: OrderInfo) {
        const path = this.folderPath(info)
        const cached = this.folderCache.get(path)
        if (cached) return cached
        const id = await this.drive.ensureFolderPath(path)
        this.folderCache.set(path, id)
        return id
    }

    /** Tải một file lên thư mục hồ sơ với tên đã đặt lại. */
    async upload(info: OrderInfo, file: Express.Multer.File, name: { itemNo: number; seq: number; extra?: string; at?: Date }) {
        this.assertAllowed(file)
        const fileName = termFileName({ orderNo: info.orderNo, itemNo: name.itemNo, originalName: file.originalname, at: name.at ?? new Date(), seq: name.seq, extra: name.extra, slugs: this.slugs })
        const parentId = await this.folderId(info)
        const uploaded = await this.drive.uploadFile({ parentId, buffer: file.buffer, fileName, mimeType: file.mimetype })
        return {
            fileId: uploaded.fileId,
            url: `/api/uploads/files/${uploaded.fileId}`,
            storedName: uploaded.fileName,
            // Tên gốc giữ nguyên để hiện trên màn hình.
            originalName: Buffer.from(file.originalname, 'latin1').toString('utf8'),
            mimeType: file.mimetype,
            sizeBytes: file.size,
            checksum: this.checksum(file.buffer),
        }
    }

    /** File trên Drive thì vào thùng rác; file cũ còn ở ổ đĩa thì xóa như trước. */
    async remove(urls: Array<string | null | undefined>) {
        for (const url of urls) {
            if (!url) continue
            const fileId = this.documents.fileIdFromUrl(url)
            if (fileId) await this.drive.trashFile(fileId).catch(() => undefined)
            else await this.local.deleteByUrls([url])
        }
    }
}
