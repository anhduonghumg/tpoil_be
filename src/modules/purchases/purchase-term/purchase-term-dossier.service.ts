import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { PurchaseBizType, PurchaseTermDossierFile } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { UploadService } from 'src/modules/uploads/uploads.service'
import { UpdateTermDossierItemDto } from './dto/term-dossier.dto'

/** Số mục của tờ "Danh sách hồ sơ mua TERM". */
const DOSSIER_ITEMS = 17

/**
 * Bộ hồ sơ TERM: file đính kèm cho từng mục (bản scan, file NCC gửi...) và đánh dấu bản giấy
 * (có bản photo, có bản gốc, đủ dấu 2 bên). Trạng thái xanh/vàng/đỏ của từng mục tính ở màn chi tiết.
 */
@Injectable()
export class PurchaseTermDossierService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly uploads: UploadService,
    ) {}

    private assertItemNo(itemNo: number) {
        if (!Number.isInteger(itemNo) || itemNo < 1 || itemNo > DOSSIER_ITEMS) {
            throw new BadRequestException({ code: 'TERM_DOSSIER_ITEM_INVALID', message: 'Mục hồ sơ không hợp lệ.' })
        }
    }

    private async assertOrder(purchaseOrderId: string) {
        const order = await this.prisma.purchaseOrder.findFirst({
            where: { id: purchaseOrderId, bizType: PurchaseBizType.TERM },
            select: { id: true },
        })
        if (!order) throw new NotFoundException('TERM_PURCHASE_ORDER_NOT_FOUND')
    }

    async uploadFiles(purchaseOrderId: string, itemNo: number, files: Express.Multer.File[], note?: string, actorId?: string | null) {
        this.assertItemNo(itemNo)
        await this.assertOrder(purchaseOrderId)
        if (!files?.length) throw new BadRequestException({ code: 'FILE_REQUIRED', message: 'Chọn file để đính kèm.' })

        const existing = await this.prisma.purchaseTermDossierFile.findMany({
            where: { purchaseOrderId, itemNo },
            select: { fileChecksum: true },
        })
        const known = new Set(existing.map((x) => x.fileChecksum).filter(Boolean))
        const created: PurchaseTermDossierFile[] = []
        for (const file of files) {
            const saved = this.uploads.saveLocal(file, `term-dossier/${purchaseOrderId}`)
            // Cùng một file tải lại hai lần thì bỏ qua.
            if (saved.checksum && known.has(saved.checksum)) {
                await this.uploads.deleteByUrls([saved.url])
                continue
            }
            if (saved.checksum) known.add(saved.checksum)
            created.push(
                await this.prisma.purchaseTermDossierFile.create({
                    data: {
                        purchaseOrderId,
                        itemNo,
                        fileName: saved.originalName,
                        fileUrl: saved.url,
                        fileChecksum: saved.checksum ?? null,
                        mimeType: saved.mimeType ?? null,
                        sizeBytes: saved.sizeBytes ?? null,
                        note: note?.trim() || null,
                        uploadedById: actorId ?? null,
                    },
                }),
            )
        }
        return created
    }

    async deleteFile(purchaseOrderId: string, fileId: string) {
        const file = await this.prisma.purchaseTermDossierFile.findFirst({ where: { id: fileId, purchaseOrderId } })
        if (!file) throw new NotFoundException({ code: 'TERM_DOSSIER_FILE_NOT_FOUND', message: 'Không tìm thấy file.' })
        await this.prisma.$transaction(async (tx) => {
            await tx.purchaseTermDossierFile.delete({ where: { id: fileId } })
            // Hết file thì không còn bản đủ dấu để đối chiếu.
            const left = await tx.purchaseTermDossierFile.count({ where: { purchaseOrderId, itemNo: file.itemNo } })
            if (!left) {
                await tx.purchaseTermDossierItem.updateMany({ where: { purchaseOrderId, itemNo: file.itemNo }, data: { bothSigned: false } })
            }
        })
        await this.uploads.deleteByUrls([file.fileUrl])
        return { id: fileId }
    }

    async updateItem(purchaseOrderId: string, itemNo: number, dto: UpdateTermDossierItemDto, actorId?: string | null) {
        this.assertItemNo(itemNo)
        await this.assertOrder(purchaseOrderId)
        if (dto.bothSigned) {
            const files = await this.prisma.purchaseTermDossierFile.count({ where: { purchaseOrderId, itemNo } })
            if (!files) {
                throw new BadRequestException({
                    code: 'TERM_DOSSIER_SIGNED_FILE_REQUIRED',
                    message: 'Đính kèm bản scan có đủ dấu 2 bên trước khi đánh dấu.',
                })
            }
        }
        const data = {
            ...(dto.hasPhoto !== undefined ? { hasPhoto: dto.hasPhoto } : {}),
            ...(dto.hasOriginal !== undefined ? { hasOriginal: dto.hasOriginal } : {}),
            ...(dto.bothSigned !== undefined ? { bothSigned: dto.bothSigned } : {}),
            ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
            updatedById: actorId ?? null,
        }
        return this.prisma.purchaseTermDossierItem.upsert({
            where: { purchaseOrderId_itemNo: { purchaseOrderId, itemNo } },
            create: { purchaseOrderId, itemNo, ...data },
            update: data,
        })
    }
}
