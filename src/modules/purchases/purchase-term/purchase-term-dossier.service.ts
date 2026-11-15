import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { PurchaseBizType, PurchaseTermDossierFile } from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { PurchaseTermFilesService } from './purchase-term-files.service'
import { UpdateTermDossierItemDto } from './dto/term-dossier.dto'

/** Số mục của tờ "Danh sách hồ sơ mua TERM". */
const DOSSIER_ITEMS = 17

/**
 * Bộ hồ sơ TERM: file đính kèm cho từng mục (bản scan, file NCC gửi...) và đánh dấu bản giấy
 * (có bản photo, có bản gốc, đủ dấu 2 bên). Trạng thái xanh/vàng/đỏ của từng mục tính ở màn chi tiết.
 */
@Injectable()
export class PurchaseTermDossierService {
    /** Số mục của bộ hồ sơ; luồng khác (mua TM lô: 4 mục) kế thừa và đổi. */
    protected readonly itemCount: number = DOSSIER_ITEMS

    constructor(
        protected readonly prisma: PrismaService,
        protected readonly files: PurchaseTermFilesService,
    ) {}

    private assertItemNo(itemNo: number) {
        if (!Number.isInteger(itemNo) || itemNo < 1 || itemNo > this.itemCount) {
            throw new BadRequestException({ code: 'TERM_DOSSIER_ITEM_INVALID', message: 'Mục hồ sơ không hợp lệ.' })
        }
    }

    protected async assertOrder(purchaseOrderId: string) {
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

        files.forEach((file) => this.files.assertAllowed(file))

        const existing = await this.prisma.purchaseTermDossierFile.findMany({ where: { purchaseOrderId, itemNo } })
        const known = new Set(existing.map((x) => x.fileChecksum).filter(Boolean))
        const info = await this.files.orderInfo(purchaseOrderId)
        let seq = existing.length
        const created: PurchaseTermDossierFile[] = []
        for (const file of files) {
            // Cùng một file tải lại hai lần thì bỏ qua, không đẩy lên Drive.
            const checksum = this.files.checksum(file.buffer)
            if (known.has(checksum)) {
                // Trả lại file đã có để màn gọi (VD nhập hóa đơn) dùng tiếp.
                const same = existing.find((x) => x.fileChecksum === checksum)
                if (same && !created.includes(same)) created.push(same)
                continue
            }
            known.add(checksum)
            seq += 1
            const saved = await this.files.upload(info, file, { itemNo, seq })
            try {
                created.push(
                    await this.prisma.purchaseTermDossierFile.create({
                        data: {
                            purchaseOrderId,
                            itemNo,
                            fileName: saved.originalName,
                            fileUrl: saved.url,
                            fileChecksum: saved.checksum,
                            mimeType: saved.mimeType ?? null,
                            sizeBytes: saved.sizeBytes ?? null,
                            note: note?.trim() || null,
                            uploadedById: actorId ?? null,
                        },
                    }),
                )
            } catch (error) {
                await this.files.remove([saved.url])
                throw error
            }
        }
        return created
    }

    /**
     * Thay file (scan lại, chọn nhầm file...): tải file mới lên thư mục hồ sơ, giữ số thứ tự của file cũ trong tên,
     * cập nhật cùng dòng, file cũ vào thùng rác Drive. Mục ký 2 bên phải xác nhận lại "đủ dấu 2 bên" cho bản mới.
     */
    async replaceFile(purchaseOrderId: string, fileId: string, file: Express.Multer.File, actorId?: string | null) {
        const current = await this.prisma.purchaseTermDossierFile.findFirst({ where: { id: fileId, purchaseOrderId } })
        if (!current) throw new NotFoundException({ code: 'TERM_DOSSIER_FILE_NOT_FOUND', message: 'Không tìm thấy file.' })
        if (!file) throw new BadRequestException({ code: 'FILE_REQUIRED', message: 'Chọn file để thay.' })
        this.files.assertAllowed(file)

        const siblings = await this.prisma.purchaseTermDossierFile.findMany({
            where: { purchaseOrderId, itemNo: current.itemNo },
            orderBy: { createdAt: 'asc' },
            select: { id: true, fileChecksum: true },
        })
        const checksum = this.files.checksum(file.buffer)
        if (siblings.some((x) => x.id !== fileId && x.fileChecksum === checksum)) {
            throw new BadRequestException({ code: 'TERM_DOSSIER_FILE_DUPLICATED', message: 'File này đã có trong mục.' })
        }
        if (current.fileChecksum === checksum) return current

        const seq = siblings.findIndex((x) => x.id === fileId) + 1
        const saved = await this.files.upload(await this.files.orderInfo(purchaseOrderId), file, { itemNo: current.itemNo, seq })
        let updated: PurchaseTermDossierFile
        try {
            updated = await this.prisma.$transaction(async (tx) => {
                const row = await tx.purchaseTermDossierFile.update({
                    where: { id: fileId },
                    data: {
                        fileName: saved.originalName,
                        fileUrl: saved.url,
                        fileChecksum: saved.checksum,
                        mimeType: saved.mimeType ?? null,
                        sizeBytes: saved.sizeBytes ?? null,
                        uploadedById: actorId ?? null,
                        createdAt: new Date(),
                    },
                })
                await tx.purchaseTermDossierItem.updateMany({ where: { purchaseOrderId, itemNo: current.itemNo }, data: { bothSigned: false } })
                return row
            })
        } catch (error) {
            await this.files.remove([saved.url])
            throw error
        }
        await this.files.remove([current.fileUrl])
        return updated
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
        await this.files.remove([file.fileUrl])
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
