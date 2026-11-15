import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { PurchaseBizType, PurchaseOrderType, SupplierInvoiceStatus } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { GoogleDriveService } from 'src/infra/google-drive/google-drive.service'
import { DocumentStorageService } from 'src/modules/uploads/document-storage.service'
import { UploadService } from 'src/modules/uploads/uploads.service'
import { PurchaseTermDossierService } from '../purchase-term/purchase-term-dossier.service'
import { PurchaseTermFilesService } from '../purchase-term/purchase-term-files.service'

/** 4 mục hồ sơ mua thương mại lô; tên ngắn dùng trong tên file. */
export const COMMERCIAL_LOT_DOSSIER_SLUGS: Record<number, string> = {
    1: 'DonDatHang',
    2: 'DeNghiTT',
    3: 'HoaDon',
    4: 'UNC',
}

/**
 * File hồ sơ đơn lô lưu Google Drive giống TERM, chỉ khác thư mục gốc:
 * MUA HANG TM / <năm đơn> / <mã NCC> / <số đơn> / <số đơn>_<số mục>_<tên mục>_<ngày>[_n].<đuôi>
 */
@Injectable()
export class CommercialLotFilesService extends PurchaseTermFilesService {
    protected readonly rootFolder = 'MUA HANG TM'
    protected readonly slugs = COMMERCIAL_LOT_DOSSIER_SLUGS

    constructor(prisma: PrismaService, drive: GoogleDriveService, documents: DocumentStorageService, local: UploadService) {
        super(prisma, drive, documents, local)
    }
}

/**
 * Bộ hồ sơ đơn mua thương mại (lô và lẻ): 1 Đơn đặt hàng · 2 Đề nghị thanh toán · 3 Hóa đơn · 4 Ủy nhiệm chi.
 * Cùng bảng dữ liệu và cách làm với hồ sơ TERM (file nhiều bản, bản photo / bản gốc, đủ dấu 2 bên).
 */
@Injectable()
export class CommercialLotDossierService extends PurchaseTermDossierService {
    protected readonly itemCount = 4

    constructor(prisma: PrismaService, files: CommercialLotFilesService) {
        super(prisma, files)
    }

    /** Hóa đơn NCC của đơn đang dùng file này làm file hóa đơn (mục 3 nối 2 chiều với hóa đơn). */
    private linkedInvoices(purchaseOrderId: string, fileUrl: string) {
        return this.prisma.supplierInvoice.findMany({
            where: { purchaseOrderId, sourceFileUrl: fileUrl, status: { not: SupplierInvoiceStatus.VOIDED } },
            select: { id: true, invoiceNo: true },
        })
    }

    async deleteFile(purchaseOrderId: string, fileId: string) {
        const file = await this.prisma.purchaseTermDossierFile.findFirst({ where: { id: fileId, purchaseOrderId } })
        if (file) {
            const invoices = await this.linkedInvoices(purchaseOrderId, file.fileUrl)
            if (invoices.length) {
                throw new BadRequestException({
                    code: 'DOSSIER_FILE_USED_BY_INVOICE',
                    message: `File đang là file của hóa đơn ${invoices.map((x) => x.invoiceNo).join(', ')}: đổi file ở hóa đơn hoặc dùng "Thay file".`,
                })
            }
        }
        return super.deleteFile(purchaseOrderId, fileId)
    }

    /** Thay file hồ sơ thì hóa đơn đang dùng file đó trỏ sang file mới. */
    async replaceFile(purchaseOrderId: string, fileId: string, file: Express.Multer.File, actorId?: string | null) {
        const current = await this.prisma.purchaseTermDossierFile.findFirst({ where: { id: fileId, purchaseOrderId } })
        const updated = await super.replaceFile(purchaseOrderId, fileId, file, actorId)
        if (current && updated.fileUrl !== current.fileUrl) {
            await this.prisma.supplierInvoice.updateMany({
                where: { purchaseOrderId, sourceFileUrl: current.fileUrl, status: { not: SupplierInvoiceStatus.VOIDED } },
                data: { sourceFileId: null, sourceFileUrl: updated.fileUrl, sourceFileName: updated.fileName, sourceFileChecksum: null },
            })
        }
        return updated
    }

    protected async assertOrder(purchaseOrderId: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: { id: purchaseOrderId, bizType: PurchaseBizType.COMMERCIAL, orderType: { in: [PurchaseOrderType.LOT, PurchaseOrderType.SINGLE] } },
            select: { id: true },
        })
        if (!order) throw new NotFoundException('COMMERCIAL_PURCHASE_NOT_FOUND')
    }
}
