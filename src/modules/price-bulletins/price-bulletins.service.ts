// price-bulletins.service.ts
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma, PriceBulletinStatus, BackgroundJobType } from '@prisma/client'

import { CreatePriceBulletinDto } from './dto/create-price-bulletin.dto'
import { UpdatePriceBulletinDto } from './dto/update-price-bulletin.dto'
import { ListPriceItemsDto } from './dto/list-price-bulletins.dto'
import { CommitImportDto } from './dto/import-price-bulletin-pdf.dto'

import { ARTIFACT_PRICE_PDF_INPUT, ARTIFACT_PRICE_PDF_PREVIEW, QB_PRICE_BULLETIN } from './jobs/price-bulletin-queues'

import { JobArtifactsService } from '../job-artifacts/job-artifacts.service'
import { PrismaService } from 'src/infra/prisma/prisma.service'

import { ProductMatcher } from './matching/product-matcher'
import { RegionMatcher } from './matching/region-matcher'
import { PricePdfPreviewLine, PricePdfPreviewResult } from './types/price-pdf-preview'
import { BackgroundJobsService } from '../background-jobs/background-jobs.service'
import * as fs from 'fs/promises'
import { createHash } from 'crypto'
import {
    PRICE_DOC_PRODUCTS,
    priceDocProductName,
    priceDocUnit,
} from './templates/price-doc-products'
import pdf = require('pdf-parse')
import Tesseract = require('tesseract.js')
import { Decimal } from '@prisma/client/runtime/library'
// const pdfParse = require('pdf-parse')
// const pdf = require('pdf-parse')
// import dayjs from 'dayjs'

type RawLine = { productNameRaw: string; priceV1: number; priceV2: number }

// function uniqKey(productId: string, regionId: string) {
//     return `${productId}__${regionId}`
// }

@Injectable()
export class PriceBulletinsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly artifacts: JobArtifactsService,
        private readonly bg: BackgroundJobsService,
        private readonly productMatcher: ProductMatcher,
        private readonly regionMatcher: RegionMatcher,
    ) {}

    async startImportPreview(file: Express.Multer.File) {
        const checksum = createHash('sha256').update(file.buffer).digest('hex')

        const run = await this.bg.createRun({
            type: BackgroundJobType.PRICE_BULLETIN_IMPORT_PDF,
            name: `Bóc tách PDF: ${file.originalname}`,
            payload: { fileName: file.originalname, checksum },
        })

        await this.artifacts.upsertArtifact({
            runId: run.id,
            kind: ARTIFACT_PRICE_PDF_INPUT,
            fileUrl: 'DB_BUFFER',
            checksum,
            content: {
                fileName: file.originalname,
                mimeType: file.mimetype,
                bufferBase64: file.buffer.toString('base64'),
            },
        })

        await this.bg.enqueueRun({
            type: BackgroundJobType.PRICE_BULLETIN_IMPORT_PDF,
            queueName: QB_PRICE_BULLETIN,
            runId: run.id,
            profile: 'pdf_parse',
        })

        return { runId: run.id, checksum, message: 'Đang xử lý file PDF...' }
    }

    async handleWorkerJob(runId: string) {
        await this.bg.markProcessing(runId)
        try {
            const input = await this.artifacts.getArtifact(runId, ARTIFACT_PRICE_PDF_INPUT)
            if (!input?.fileUrl) throw new Error('Không tìm thấy tệp tin PDF')

            const content = input.content as { bufferBase64?: string } | null
            const buffer = content?.bufferBase64 ? Buffer.from(content.bufferBase64, 'base64') : input?.fileUrl ? await fs.readFile(input.fileUrl) : null
            if (!buffer) throw new Error('PDF input not found')
            const preview = await this.parseAndMapPdf(buffer)

            await this.artifacts.upsertArtifact({
                runId,
                kind: ARTIFACT_PRICE_PDF_PREVIEW,
                content: preview as any,
                checksum: input.checksum ?? undefined,
            })
            await this.artifacts.deleteArtifact(runId, ARTIFACT_PRICE_PDF_INPUT)

            await this.bg.markSuccess(runId, { stats: preview.stats })
            return preview
        } catch (err) {
            await this.artifacts.deleteArtifact(runId, ARTIFACT_PRICE_PDF_INPUT).catch(() => undefined)
            await this.bg.markFailed(runId, err)
            throw err
        }
    }

    async list(q: {
        keyword?: string
        status?: PriceBulletinStatus
        page?: number
        pageSize?: number
        dateFrom?: string
        dateTo?: string
        productIds?: string[]
        moitStatus?: 'SENT' | 'FAILED' | 'NOT_SENT'
    }) {
        const page = q.page ?? 1
        const pageSize = q.pageSize ?? 50
        const keyword = (q.keyword ?? '').trim()
        const productIds = q.productIds?.filter(Boolean) ?? []
        // Ngày người dùng chọn là ngày Việt Nam: 00:00 +07:00, "đến" tính hết ngày đó.
        const vnDay = (day: string) => new Date(`${day}T00:00:00+07:00`)
        const effectiveFrom: Prisma.DateTimeFilter = {
            ...(q.dateFrom ? { gte: vnDay(q.dateFrom) } : {}),
            ...(q.dateTo ? { lt: new Date(vnDay(q.dateTo).getTime() + 24 * 3_600_000) } : {}),
        }

        const where: Prisma.PriceBulletinWhereInput = {
            ...(q.status ? { status: q.status } : {}),
            ...(q.moitStatus ? await this.moitStatusWhere(q.moitStatus) : {}),
            ...(q.dateFrom || q.dateTo ? { effectiveFrom } : {}),
            ...(productIds.length ? { items: { some: { productId: { in: productIds } } } } : {}),
            ...(keyword
                ? {
                      OR: [
                          { decisionNo: { contains: keyword, mode: 'insensitive' } },
                          { note: { contains: keyword, mode: 'insensitive' } },
                          { source: { contains: keyword, mode: 'insensitive' } },
                          { fileChecksum: { contains: keyword, mode: 'insensitive' } },
                      ],
                  }
                : {}),
        }

        const [total, items] = await Promise.all([
            this.prisma.priceBulletin.count({ where }),
            this.prisma.priceBulletin.findMany({
                where,
                orderBy: [{ effectiveFrom: 'desc' }],
                skip: (page - 1) * pageSize,
                take: pageSize,
                include: {
                    items: {
                        ...(productIds.length ? { where: { productId: { in: productIds } } } : {}),
                        include: {
                            product: { select: { id: true, code: true, name: true } },
                            region: { select: { id: true, code: true, name: true } },
                        },
                        orderBy: [{ productId: 'asc' }, { regionId: 'asc' }],
                    },
                    // Lần gửi Bộ Công Thương gần nhất (cả lỗi) cho cột "Gửi Bộ" của danh sách.
                    emailLogs: {
                        orderBy: { createdAt: 'desc' },
                        take: 1,
                        select: { status: true, createdAt: true, error: true },
                    },
                },
            }),
        ])

        return { items, total, page, pageSize }
    }

    /**
     * Lọc theo trạng thái gửi Bộ, cùng quy tắc với nhãn cột "Gửi Bộ": lần bấm gửi gần nhất lỗi thì là
     * "Gửi lỗi" (kể cả trước đó đã gửi được); "Đã gửi" = đã gửi được và lần gần nhất không lỗi;
     * "Chưa gửi" = bảng đã phát hành, chưa gửi được lần nào và cũng chưa từng bấm gửi lỗi.
     */
    private async moitStatusWhere(status: 'SENT' | 'FAILED' | 'NOT_SENT'): Promise<Prisma.PriceBulletinWhereInput> {
        const rows = await this.prisma.$queryRaw<{ bulletinId: string }[]>`
            SELECT "bulletinId" FROM (
                SELECT DISTINCT ON ("bulletinId") "bulletinId", "status"
                FROM "PriceBulletinEmailLog"
                ORDER BY "bulletinId", "createdAt" DESC
            ) last
            WHERE last."status" = 'FAILED'
        `
        const failedIds = rows.map((r) => r.bulletinId)
        if (status === 'FAILED') return { id: { in: failedIds } }
        if (status === 'SENT') return { moitEmailSentAt: { not: null }, id: { notIn: failedIds } }
        return { status: PriceBulletinStatus.PUBLISHED, moitEmailSentAt: null, id: { notIn: failedIds } }
    }

    async listPriceItems(dto: ListPriceItemsDto) {
        const page = Math.max(1, Number(dto.page ?? 1))
        const pageSize = Math.min(200, Math.max(1, Number(dto.pageSize ?? 50)))
        const keyword = (dto.keyword ?? '').trim()
        const onDate = (dto.onDate ?? '').trim()

        const and: Prisma.PriceBulletinItemWhereInput[] = []

        if (dto.productId) and.push({ productId: dto.productId })
        if (dto.regionId) and.push({ regionId: dto.regionId })

        const bulletinWhere: Prisma.PriceBulletinWhereInput = {
            ...(dto.status ? { status: dto.status } : {}),
            ...(onDate
                ? {
                      effectiveFrom: { lte: new Date(`${onDate}T23:59:59.999Z`) },
                      OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(`${onDate}T00:00:00.000Z`) } }],
                  }
                : {}),
        }

        if (Object.keys(bulletinWhere).length) {
            and.push({ bulletin: { is: bulletinWhere } })
        }

        if (keyword) {
            and.push({
                OR: [
                    { product: { is: { name: { contains: keyword, mode: 'insensitive' } } } },
                    { product: { is: { code: { contains: keyword, mode: 'insensitive' } } } },
                    { region: { is: { name: { contains: keyword, mode: 'insensitive' } } } },
                    { region: { is: { code: { contains: keyword, mode: 'insensitive' } } } },
                ],
            })
        }

        const where: Prisma.PriceBulletinItemWhereInput = and.length ? { AND: and } : {}

        const [total, items] = await Promise.all([
            this.prisma.priceBulletinItem.count({ where }),
            this.prisma.priceBulletinItem.findMany({
                where,
                skip: (page - 1) * pageSize,
                take: pageSize,
                orderBy: [{ bulletin: { effectiveFrom: 'desc' } }, { product: { name: 'asc' } }, { region: { name: 'asc' } }],
                select: {
                    id: true,
                    price: true,
                    productId: true,
                    regionId: true,
                    bulletinId: true,
                    product: { select: { id: true, code: true, name: true } },
                    region: { select: { id: true, code: true, name: true } },
                    bulletin: {
                        select: {
                            id: true,
                            status: true,
                            effectiveFrom: true,
                            effectiveTo: true,
                        },
                    },
                },
            }),
        ])

        return {
            items: items.map((x) => ({
                id: x.id,
                price: x.price,
                productId: x.productId,
                productCode: x.product?.code ?? '',
                productName: x.product?.name ?? '',
                regionId: x.regionId,
                regionCode: x.region?.code ?? '',
                regionName: x.region?.name ?? '',
                bulletinId: x.bulletinId,
                status: x.bulletin.status,
                effectiveFrom: x.bulletin.effectiveFrom,
                effectiveTo: x.bulletin.effectiveTo,
            })),
            total,
            page,
            pageSize,
        }
    }

    /**
     * Mặt hàng được phép lên bảng giá bán lẻ, đúng thứ tự của mẫu văn bản.
     *
     * Không trả cả danh mục sản phẩm: danh mục còn giữ loại đã ngừng bán, mà bảng giá
     * niêm yết thì không được có nó. Dùng chung nguồn với bản in nên lưới nhập và tờ
     * thông báo không bao giờ lệch nhau về mặt hàng lẫn thứ tự.
     */
    async productsForPriceDoc() {
        const codes = PRICE_DOC_PRODUCTS.map((item) => item.code)
        const rows = await this.prisma.product.findMany({
            where: { code: { in: codes } },
            select: { id: true, code: true, name: true, uom: true },
        })
        const byCode = new Map(rows.map((row) => [row.code, row]))
        // Duyệt theo codes để giữ thứ tự đã khai; mã chưa có trong danh mục thì bỏ qua.
        return codes.flatMap((code) => {
            const row = byCode.get(code)
            if (!row) return []
            return [
                {
                    id: row.id,
                    code: row.code,
                    name: row.name,
                    uom: row.uom,
                    label: priceDocProductName(code, row.name),
                    priceUnit: priceDocUnit(row.uom),
                },
            ]
        })
    }

    async detail(id: string) {
        const row = await this.prisma.priceBulletin.findUnique({
            where: { id },
            include: {
                items: {
                    include: {
                        product: { select: { id: true, code: true, name: true, uom: true } },
                        region: { select: { id: true, code: true, name: true } },
                    },
                    orderBy: [{ regionId: 'asc' }],
                },
            },
        })
        if (!row) throw new NotFoundException('PriceBulletin not found')
        return row
    }

    private parseVnNumber(s: string) {
        const cleaned = String(s ?? '')
            .replace(/[^\d.,]/g, '')
            .replace(/,/g, '.')
        return Number(cleaned.replace(/\./g, ''))
    }

    private stripVietnamese(input: string) {
        return String(input ?? '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/đ/g, 'd')
            .replace(/Đ/g, 'D')
    }

    private normalizeProductName(raw: string) {
        return raw
            .replace(/\s+/g, ' ')
            .replace(/\bRON\s+95\s*[- ]?111\b/gi, 'RON 95-III')
            .replace(/\bRON\s+95\s*[- ]?II1\b/gi, 'RON 95-III')
            .replace(/\bRON\s+92\s*[- ]?11\b/gi, 'RON 92-II')
            .replace(/\b0,05S\s*[- ]?[I1]\]/gi, '0,05S-II')
            .replace(/\b0,001S\s*[- ]?V\b/gi, '0,001S-V')
            .trim()
    }

    private extractTpoilData(text: string): { effectiveFrom: Date; lines: RawLine[] } {
        const t = text
            .replace(/\u00A0/g, ' ')
            .replace(/\r/g, ' ')
            .replace(/\n/g, ' ')
            .replace(/\s+/g, ' ')

        const effMatch = t.match(/hiệu lực từ\s*(\d{1,2})\s*giờ\s*(\d{1,2})\s*phút,?\s*ngày\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i)
        if (!effMatch) throw new Error('Không tìm thấy mốc thời gian hiệu lực')
        const [_, hh, mm, dd, MM, yyyy] = effMatch
        const effectiveFrom = new Date(Date.UTC(Number(yyyy), Number(MM) - 1, Number(dd), Number(hh) - 7, Number(mm)))

        const lineRegex = /(Xăng|Dầu|Điêzen|Mazut)\s+([^Đ]+?)\s+Đồng\/lít\s+([\d.,]+)\s+([\d.,]+)/gi

        const lines: RawLine[] = []
        let match

        while ((match = lineRegex.exec(t)) !== null) {
            const productNameRaw = `${match[1]} ${match[2]}`.trim()

            const priceV1 = this.parseVnNumber(match[3])
            const priceV2 = this.parseVnNumber(match[4])

            if (priceV1 > 0 && priceV2 > 0) {
                lines.push({ productNameRaw, priceV1, priceV2 })
            }
        }

        return { effectiveFrom, lines }
    }

    private extractTpoilDataNormalized(text: string): { effectiveFrom: Date; lines: RawLine[] } {
        const normalized = this.stripVietnamese(text)
            .replace(/\u00A0/g, ' ')
            .replace(/[|]/g, ' ')
            .replace(/[–—]/g, '-')
        const t = normalized
            .replace(/\r/g, ' ')
            .replace(/\n/g, ' ')
            .replace(/\s+/g, ' ')

        const effMatch = t.match(/hieu\s+luc\s+tu\s*(\d{1,2})\s*gio\s*(\d{1,2})\s*phut,?\s*ngay\s*(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/i)
        if (!effMatch) throw new Error('Khong tim thay moc thoi gian hieu luc')
        const [_, hh, mm, dd, MM, yyyy] = effMatch
        const effectiveFrom = new Date(Date.UTC(Number(yyyy), Number(MM) - 1, Number(dd), Number(hh) - 7, Number(mm)))

        const lines: RawLine[] = []
        const seen = new Set<string>()
        const addLine = (productNameRaw: string, priceV1Raw: string, priceV2Raw: string) => {
            const priceV1 = this.parseVnNumber(priceV1Raw)
            const priceV2 = this.parseVnNumber(priceV2Raw)
            const productStarts = Array.from(productNameRaw.matchAll(/\b(Xang|Dau|Diezen|Mazut)\b/gi))
            if (productStarts.length > 1) {
                productNameRaw = productNameRaw.slice(productStarts[productStarts.length - 1].index)
            }
            const normalizedName = this.normalizeProductName(productNameRaw)
            const key = `${normalizedName}:${priceV1}:${priceV2}`

            if (normalizedName && priceV1 > 0 && priceV2 > 0 && !seen.has(key)) {
                seen.add(key)
                lines.push({ productNameRaw: normalizedName, priceV1, priceV2 })
            }
        }

        const textLineRegex = /\b(Xang|Dau|Diezen|Mazut)\s+(.{1,80}?)\s+Dong\s*\/\s*lit\s+([\d.,]+)\s+([\d.,]+)/gi
        let match
        while ((match = textLineRegex.exec(t)) !== null) {
            addLine(`${match[1]} ${match[2]}`, match[3], match[4])
        }

        const ocrLineRegex = /\b(Xang|Dau|Diezen|Mazut)\s+(.{1,80}?)\s+(\d[\d.,]{3,})\s*-?\s+(\d[\d.,]{3,})\b/i
        for (const line of normalized.split(/\r?\n/)) {
            const compactLine = line.replace(/\s+/g, ' ').trim()
            if (compactLine.length > 180) continue
            const lineMatch = compactLine.match(ocrLineRegex)
            if (lineMatch) {
                addLine(`${lineMatch[1]} ${lineMatch[2]}`, lineMatch[3], lineMatch[4])
            }
        }

        return { effectiveFrom, lines }
    }

    private async assertProducts(productIds: string[]) {
        const products = await this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true },
        })
        const ok = new Set(products.map((x) => x.id))
        const invalid = productIds.filter((id) => !ok.has(id))
        if (invalid.length) {
            throw new BadRequestException({ code: 'INVALID_PRODUCTS', message: 'Có sản phẩm không hợp lệ', invalidProductIds: invalid })
        }
    }

    private async assertRegions(regionIds: string[]) {
        const regions = await this.prisma.priceRegion.findMany({
            where: { id: { in: regionIds }, isActive: true },
            select: { id: true },
        })
        const ok = new Set(regions.map((x) => x.id))
        const invalid = regionIds.filter((id) => !ok.has(id))
        if (invalid.length) {
            throw new BadRequestException({ code: 'INVALID_REGIONS', message: 'Có vùng giá không hợp lệ', invalidRegionIds: invalid })
        }
    }

    private normalizeDateOnly(s: string) {
        return new Date(`${s}T00:00:00.000+07:00`)
    }

    /**
     * Thời điểm áp dụng phải giữ được GIỜ: quyết định điều chỉnh giá luôn ghi "có hiệu lực
     * từ 15 giờ 00 phút". Chuỗi chỉ có ngày thì vẫn hiểu là 00:00 giờ Việt Nam như cũ, nên
     * dữ liệu và bản nhập từ PDF trước đây không đổi nghĩa.
     */
    private normalizeMoment(s: string) {
        const value = s.trim()
        return /^d{4}-d{2}-d{2}$/.test(value)
            ? new Date(`${value}T00:00:00.000+07:00`)
            : new Date(value)
    }

    async create(dto: CreatePriceBulletinDto) {
        if (!dto.items?.length) throw new BadRequestException({ code: 'REQUIRED_ITEMS', message: 'Cần ít nhất 1 dòng giá' })

        const productIds = Array.from(new Set(dto.items.map((x) => x.productId)))
        const regionIds = Array.from(new Set(dto.items.map((x) => x.regionId)))
        await this.assertProducts(productIds)
        await this.assertRegions(regionIds)

        const effectiveFrom = this.normalizeMoment(dto.effectiveFrom)
        const effectiveTo = dto.effectiveTo ? this.normalizeMoment(dto.effectiveTo) : null
        if (effectiveTo && effectiveTo < effectiveFrom) {
            throw new BadRequestException({ code: 'INVALID_DATE_RANGE', message: 'effectiveTo phải >= effectiveFrom' })
        }

        return this.prisma.$transaction(async (tx) => {
            const bulletin = await tx.priceBulletin.create({
                data: {
                    status: dto.status ?? PriceBulletinStatus.DRAFT,
                    effectiveFrom,
                    effectiveTo,
                    note: dto.note?.trim() || null,
                    fileUrl: dto.fileUrl?.trim() || null,
                    fileChecksum: dto.fileChecksum?.trim() || null,
                    decisionNo: dto.decisionNo?.trim() || null,
                    basisDocNo: dto.basisDocNo?.trim() || null,
                    basisDocDate: dto.basisDocDate ? this.normalizeMoment(dto.basisDocDate) : null,
                    publishedAt: effectiveFrom,
                },
            })

            await tx.priceBulletinItem.createMany({
                data: dto.items.map((x) => ({
                    bulletinId: bulletin.id,
                    productId: x.productId,
                    regionId: x.regionId,
                    price: x.price,
                    note: x.note?.trim() || null,
                })),
            })

            return bulletin
        })
    }

    async update(id: string, dto: UpdatePriceBulletinDto) {
        const current = await this.prisma.priceBulletin.findUnique({ where: { id } })
        if (!current) throw new NotFoundException('PriceBulletin not found')
        if (current.status !== PriceBulletinStatus.DRAFT) {
            throw new BadRequestException({ code: 'LOCKED', message: 'Chỉ được sửa khi trạng thái DRAFT' })
        }

        const patch: Prisma.PriceBulletinUpdateInput = {
            ...(dto.effectiveFrom !== undefined ? { effectiveFrom: this.normalizeMoment(dto.effectiveFrom) } : {}),
            ...(dto.effectiveTo !== undefined ? { effectiveTo: dto.effectiveTo ? this.normalizeMoment(dto.effectiveTo) : null } : {}),
            ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
            ...(dto.fileUrl !== undefined ? { fileUrl: dto.fileUrl?.trim() || null } : {}),
            ...(dto.fileChecksum !== undefined ? { fileChecksum: dto.fileChecksum?.trim() || null } : {}),
            ...(dto.decisionNo !== undefined ? { decisionNo: dto.decisionNo?.trim() || null } : {}),
            ...(dto.basisDocNo !== undefined ? { basisDocNo: dto.basisDocNo?.trim() || null } : {}),
            ...(dto.basisDocDate !== undefined
                ? { basisDocDate: dto.basisDocDate ? this.normalizeMoment(dto.basisDocDate) : null }
                : {}),
        }

        const shouldReplaceItems = dto.items !== undefined

        if (shouldReplaceItems) {
            if (!dto?.items?.length) {
                throw new BadRequestException({ code: 'REQUIRED_ITEMS', message: 'Cần ít nhất 1 dòng giá' })
            }
            const productIds = Array.from(new Set(dto.items.map((x) => x.productId)))
            const regionIds = Array.from(new Set(dto.items.map((x) => x.regionId)))
            await this.assertProducts(productIds)
            await this.assertRegions(regionIds)
        }

        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.priceBulletin.update({ where: { id }, data: patch })

            if (shouldReplaceItems) {
                await tx.priceBulletinItem.deleteMany({ where: { bulletinId: id } })
                await tx.priceBulletinItem.createMany({
                    data: dto.items!.map((x) => ({
                        bulletinId: id,
                        productId: x.productId,
                        regionId: x.regionId,
                        price: x.price,
                        note: x.note?.trim() || null,
                    })),
                })
            }

            return updated
        })
    }

    async publish(id: string) {
        const current = await this.prisma.priceBulletin.findUnique({ where: { id } })
        if (!current) throw new NotFoundException('PriceBulletin not found')
        if (current.status === PriceBulletinStatus.VOID) {
            throw new BadRequestException({ code: 'VOIDED', message: 'Bản ghi đã VOID' })
        }

        const now = new Date()
        return this.prisma.priceBulletin.update({
            where: { id },
            data: {
                status: PriceBulletinStatus.PUBLISHED,
                publishedAt: current.publishedAt ?? now,
            },
        })
    }

    async void(id: string) {
        const current = await this.prisma.priceBulletin.findUnique({ where: { id } })
        if (!current) throw new NotFoundException('PriceBulletin not found')
        return this.prisma.priceBulletin.update({ where: { id }, data: { status: PriceBulletinStatus.VOID } })
    }

    async regionsSelect(keyword?: string) {
        const k = (keyword ?? '').trim()

        const items = await this.prisma.priceRegion.findMany({
            where: {
                isActive: true,
                ...(k
                    ? {
                          OR: [{ code: { contains: k, mode: 'insensitive' } }, { name: { contains: k, mode: 'insensitive' } }],
                      }
                    : {}),
            },
            orderBy: [{ code: 'asc' }],
            take: 50,
            select: { id: true, code: true, name: true },
        })

        return items
    }

    /*
    async quotePrice(args: { productId: string; regionCode: string; onDate?: string }) {
        const region = await this.prisma.priceRegion.findUnique({
            where: { code: args.regionCode },
            select: { id: true, code: true, name: true },
        })
        if (!region) throw new NotFoundException('PRICE_REGION_NOT_FOUND')

        const on = args.onDate ? new Date(args.onDate) : new Date()
        if (Number.isNaN(on.getTime())) throw new BadRequestException('INVALID_ON_DATE')

        const bulletin = await this.prisma.priceBulletin.findFirst({
            where: {
                status: PriceBulletinStatus.PUBLISHED,
                effectiveFrom: { lte: on },
                OR: [{ effectiveTo: null }, { effectiveTo: { gt: on } }],
            },
            orderBy: [{ effectiveFrom: 'desc' }],
            select: {
                id: true,
                publishedAt: true,
                effectiveFrom: true,
                effectiveTo: true,
            },
        })

        if (!bulletin) {
            return {
                ok: false,
                reason: 'NO_PUBLISHED_BULLETIN',
                productId: args.productId,
                region: { code: region.code, name: region.name },
                onDate: on.toISOString(),
            }
        }

        const item = await this.prisma.priceBulletinItem.findFirst({
            where: {
                bulletinId: bulletin.id,
                productId: args.productId,
                regionId: region.id,
            },
            select: { price: true },
        })

        if (!item) {
            return {
                ok: false,
                reason: 'NO_PRICE_FOR_PRODUCT_REGION',
                productId: args.productId,
                region: { code: region.code, name: region.name },
                bulletin,
            }
        }

        return {
            ok: true,
            productId: args.productId,
            region: { code: region.code, name: region.name },
            bulletin,
            price: item.price,
        }
    }
        */

    /**
     * Đổi ngày tra giá thành thời điểm cụ thể.
     *
     * Đơn chỉ ghi ngày, còn bảng giá đổi giữa ngày (thường 15:00 thứ Năm). Chuỗi "YYYY-MM-DD"
     * mà để `new Date()` tự đọc thì thành 00:00 UTC = 07:00 sáng VN, nên đơn ngày đổi giá luôn
     * ra giá cũ kể cả khi bán buổi chiều. Ở đây ngày được hiểu theo lịch VN:
     * - ngày hôm nay → giá tại lúc này (nhập sau giờ đổi thì ra giá mới);
     * - ngày đã qua / tương lai → giá đầu ngày; nếu trong ngày có đổi giá thì kèm `dayChange`
     *   để màn hình cho người nhập chọn trước/sau giờ đổi.
     * Chuỗi có giờ đầy đủ thì dùng nguyên thời điểm đó.
     */
    private resolveQuoteMoment(onDate?: string): { on: Date; dayStart: Date; dayEnd: Date } {
        const DAY_MS = 24 * 3600 * 1000
        const VN_OFFSET_MS = 7 * 3600 * 1000
        const now = new Date()
        const vnDayStartOf = (d: Date) =>
            new Date(Math.floor((d.getTime() + VN_OFFSET_MS) / DAY_MS) * DAY_MS - VN_OFFSET_MS)

        const raw = (onDate ?? '').trim()
        if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            const dayStart = new Date(`${raw}T00:00:00+07:00`)
            if (Number.isNaN(dayStart.getTime())) throw new BadRequestException('INVALID_ON_DATE')
            const dayEnd = new Date(dayStart.getTime() + DAY_MS)
            const on = now >= dayStart && now < dayEnd ? now : dayStart
            return { on, dayStart, dayEnd }
        }

        const on = raw ? new Date(raw) : now
        if (Number.isNaN(on.getTime())) throw new BadRequestException('INVALID_ON_DATE')
        const dayStart = vnDayStartOf(on)
        return { on, dayStart, dayEnd: new Date(dayStart.getTime() + DAY_MS) }
    }

    /** Giá đang hiệu lực của từng mặt hàng tại một thời điểm (bảng giá đã công bố). */
    private async pricesAt(productIds: string[], regionId: string, on: Date) {
        const rows = await this.prisma.priceBulletinItem.findMany({
            where: {
                productId: { in: productIds },
                regionId,
                bulletin: {
                    is: {
                        status: PriceBulletinStatus.PUBLISHED,
                        effectiveFrom: { lte: on },
                        OR: [{ effectiveTo: null }, { effectiveTo: { gt: on } }], // end exclusive
                    },
                },
            },
            orderBy: [{ bulletin: { effectiveFrom: 'desc' } }],
            select: {
                productId: true,
                price: true,
                bulletin: { select: { id: true, publishedAt: true, effectiveFrom: true, effectiveTo: true } },
            },
        })
        const map = new Map<string, (typeof rows)[number]>()
        for (const r of rows) if (!map.has(r.productId)) map.set(r.productId, r)
        return map
    }

    async quotePrice(args: { productId: string; regionCode: string; onDate?: string }) {
        const region = await this.prisma.priceRegion.findUnique({
            where: { code: args.regionCode },
            select: { id: true, code: true, name: true },
        })
        if (!region) throw new NotFoundException('PRICE_REGION_NOT_FOUND')

        const { on } = this.resolveQuoteMoment(args.onDate)

        const row = await this.prisma.priceBulletinItem.findFirst({
            where: {
                productId: args.productId,
                regionId: region.id,
                bulletin: {
                    is: {
                        status: PriceBulletinStatus.PUBLISHED,
                        effectiveFrom: { lte: on },
                        OR: [{ effectiveTo: null }, { effectiveTo: { gt: on } }], // end exclusive
                    },
                },
            },
            orderBy: [{ bulletin: { effectiveFrom: 'desc' } }],
            select: {
                price: true,
                bulletin: { select: { id: true, publishedAt: true, effectiveFrom: true, effectiveTo: true } },
            },
        })

        if (!row) {
            return {
                ok: false,
                reason: 'NO_PRICE',
                productId: args.productId,
                region: { code: region.code, name: region.name },
                onDate: on.toISOString(),
            }
        }

        return {
            ok: true,
            productId: args.productId,
            region: { code: region.code, name: region.name },
            bulletin: row.bulletin,
            price: row.price,
        }
    }

    async quoteBatch(args: { productIds: string[]; regionCode: string; onDate?: string }) {
        const regionCode = (args.regionCode ?? '').trim()
        if (!regionCode) {
            throw new BadRequestException({ code: 'REGION_CODE_REQUIRED', message: 'regionCode is required' })
        }

        const region = await this.prisma.priceRegion.findUnique({
            where: { code: regionCode },
            select: { id: true, code: true, name: true },
        })
        if (!region) throw new NotFoundException('PRICE_REGION_NOT_FOUND')

        const { on, dayStart, dayEnd } = this.resolveQuoteMoment(args.onDate)
        const productIds = [...new Set(args.productIds)]
        const priceMap = await this.pricesAt(productIds, region.id, on)

        // Ngày có đổi giá: lấy giá đầu ngày và giá sau lần đổi cuối cùng trong ngày.
        const lastChange = await this.prisma.priceBulletin.findFirst({
            where: { status: PriceBulletinStatus.PUBLISHED, effectiveFrom: { gt: dayStart, lt: dayEnd } },
            orderBy: { effectiveFrom: 'desc' },
            select: { effectiveFrom: true },
        })
        let beforeMap: typeof priceMap | null = null
        let afterMap: typeof priceMap | null = null
        if (lastChange) {
            ;[beforeMap, afterMap] = await Promise.all([
                this.pricesAt(productIds, region.id, dayStart),
                this.pricesAt(productIds, region.id, lastChange.effectiveFrom),
            ])
        }

        const firstBulletin = priceMap.values().next().value?.bulletin

        return {
            ok: true,
            region: { code: region.code, name: region.name },
            bulletin: firstBulletin ?? null,
            quotedAt: on,
            items: args.productIds.map((pid) => {
                const before = beforeMap?.get(pid)?.price ?? null
                const after = afterMap?.get(pid)?.price ?? null
                const changed = lastChange && before != null && after != null && !new Decimal(before).equals(after)
                return {
                    productId: pid,
                    price: priceMap.get(pid)?.price ?? null,
                    dayChange: changed ? { changeAt: lastChange.effectiveFrom, priceBefore: before, priceAfter: after } : null,
                }
            }),
        }
    }

    async importPdfCommit(dto: CommitImportDto) {
        const newFrom = new Date(dto.effectiveFrom)
        if (Number.isNaN(newFrom.getTime())) {
            throw new BadRequestException({ code: 'INVALID_EFFECTIVE_FROM', message: 'effectiveFrom không hợp lệ' })
        }

        if (!dto.lines?.length) {
            throw new BadRequestException({ code: 'REQUIRED_LINES', message: 'Cần ít nhất 1 dòng giá' })
        }

        const invalid = dto.lines.filter((l) => !l.productId || !l.regionId || !Number.isFinite(l.price) || l.price <= 0)
        if (invalid.length) {
            throw new BadRequestException({ code: 'INVALID_LINES', message: 'Có dòng giá không hợp lệ', count: invalid.length })
        }

        const seen = new Set<string>()
        const dup: Array<{ productId: string; regionId: string }> = []
        for (const l of dto.lines) {
            const k = `${l.productId}::${l.regionId}`
            if (seen.has(k)) dup.push({ productId: l.productId, regionId: l.regionId })
            seen.add(k)
        }
        if (dup.length) {
            throw new BadRequestException({ code: 'DUPLICATE_LINES', message: 'Trùng dòng (product, region)', duplicates: dup })
        }

        await this.assertProducts(Array.from(new Set(dto.lines.map((x) => x.productId))))
        await this.assertRegions(Array.from(new Set(dto.lines.map((x) => x.regionId))))

        return this.prisma.$transaction(async (tx) => {
            const sameTime = await tx.priceBulletin.findFirst({
                where: { effectiveFrom: newFrom, status: PriceBulletinStatus.PUBLISHED },
                select: { id: true },
            })

            if (sameTime) {
                if (!dto.isOverride) {
                    throw new BadRequestException({ code: 'SAME_TIME_EXISTS', message: 'Đã có bảng giá PUBLISHED tại effectiveFrom này' })
                }
                await tx.priceBulletin.updateMany({
                    where: { effectiveFrom: newFrom, status: PriceBulletinStatus.PUBLISHED },
                    data: { status: PriceBulletinStatus.VOID },
                })
            }

            const nextB = await tx.priceBulletin.findFirst({
                where: { effectiveFrom: { gt: newFrom }, status: PriceBulletinStatus.PUBLISHED },
                orderBy: { effectiveFrom: 'asc' },
                select: { id: true, effectiveFrom: true },
            })

            const prevB = await tx.priceBulletin.findFirst({
                where: { effectiveFrom: { lt: newFrom }, status: PriceBulletinStatus.PUBLISHED },
                orderBy: { effectiveFrom: 'desc' },
                select: { id: true, effectiveFrom: true, effectiveTo: true },
            })

            if (nextB && !(newFrom < nextB.effectiveFrom)) {
                throw new BadRequestException({ code: 'INVALID_TIMELINE', message: 'effectiveFrom không hợp lệ so với bảng giá kế tiếp' })
            }
            if (prevB && !(prevB.effectiveFrom < newFrom)) {
                throw new BadRequestException({ code: 'INVALID_TIMELINE', message: 'effectiveFrom không hợp lệ so với bảng giá trước đó' })
            }

            if (prevB) {
                await tx.priceBulletin.update({
                    where: { id: prevB.id },
                    data: { effectiveTo: newFrom },
                })
            }

            const bulletin = await tx.priceBulletin.create({
                data: {
                    status: PriceBulletinStatus.PUBLISHED,
                    effectiveFrom: newFrom,
                    effectiveTo: nextB ? nextB.effectiveFrom : null,
                    publishedAt: new Date(),
                    source: 'PDF_IMPORT_PREVIEW_COMMIT',
                },
                select: { id: true, effectiveFrom: true, effectiveTo: true, status: true },
            })

            await tx.priceBulletinItem.createMany({
                data: dto.lines.map((l) => ({
                    bulletinId: bulletin.id,
                    productId: l.productId,
                    regionId: l.regionId,
                    price: l.price,
                })),
            })

            return bulletin
        })
    }

    private async readPdfTextWithOcrFallback(buffer: Buffer) {
        const parsed = await pdf(buffer)
        const pdfText = parsed.text || ''

        if (pdfText.trim().length > 50) {
            try {
                this.extractTpoilDataNormalized(pdfText)
                return pdfText
            } catch {
                // Some PDFs expose partial text but keep the table/effective time as images.
            }
        }

        const { pdf: pdfToImg } = await import('pdf-to-img')
        const document = await pdfToImg(buffer, { scale: 3 })
        const pageTexts: string[] = []
        let pageNo = 0

        for await (const image of document) {
            pageNo += 1
            const result = await Tesseract.recognize(image, 'vie+eng', {
                cachePath: '.cache/tesseract',
            } as any)
            pageTexts.push(result.data.text || '')
            if (pageNo >= 3) break
        }

        return pageTexts.join('\n')
    }

    async parseAndMapPdf(buffer: Buffer): Promise<PricePdfPreviewResult> {
        const rawText = await this.readPdfTextWithOcrFallback(buffer)
        const { effectiveFrom, lines: rawLines } = this.extractTpoilDataNormalized(rawText)
        const r1 = await this.regionMatcher.findByCodeOrName('VÙNG I')
        const r2 = await this.regionMatcher.findByCodeOrName('VÙNG II')
        const previewLines: PricePdfPreviewLine[] = []
        const warnings: string[] = []

        let rowNo = 0

        for (const raw of rawLines) {
            rowNo++

            const match = await this.productMatcher.match(raw.productNameRaw, { source: 'TPOIL' })

            const pairs: Array<{ region: typeof r1; price: number; label: string }> = [
                { region: r1, price: raw.priceV1, label: 'VÙNG I' },

                { region: r2, price: raw.priceV2, label: 'VÙNG II' },
            ]

            for (const p of pairs) {
                const issues: any[] = []

                const price = p.price

                if (!Number.isFinite(price) || price <= 0) {
                    issues.push({ code: 'INVALID_PRICE', message: `Giá không hợp lệ (${p.label})` })
                }

                if (!p.region) {
                    issues.push({ code: 'REGION_NOT_FOUND', message: `Không tìm thấy vùng giá: ${p.label}` })
                }

                if (match.ok) {
                    previewLines.push({
                        rowNo,
                        productRaw: raw.productNameRaw,
                        canonicalKey: match.canonicalKey,
                        productId: match.productId,
                        matchedBy: match.matchedBy,
                        confidence: match.confidence,
                        regionId: p.region?.id,
                        regionCode: p.region?.code,
                        regionName: p.region?.name,
                        price,
                        issues,
                    })
                } else {
                    const code = match.reason === 'AMBIGUOUS' ? 'PRODUCT_AMBIGUOUS' : 'PRODUCT_NOT_FOUND'

                    issues.push({
                        code,
                        message: match.reason === 'AMBIGUOUS' ? 'Tên sản phẩm mơ hồ, cần chọn thủ công' : 'Không tìm thấy sản phẩm trong danh mục',
                        suggestions: match.suggestions,
                    })

                    previewLines.push({
                        rowNo,
                        productRaw: raw.productNameRaw,
                        canonicalKey: match.canonicalKey,
                        regionId: p.region?.id,
                        regionCode: p.region?.code,
                        regionName: p.region?.name,
                        price,
                        issues,
                    })
                }
            }
        }

        const conflict = await this.checkTimeConflict(effectiveFrom)
        const total = previewLines.length
        const withIssues = previewLines.filter((x) => x.issues?.length).length
        const notFound = previewLines.filter((x) => x.issues?.some((i: any) => i.code === 'PRODUCT_NOT_FOUND')).length
        const ambiguous = previewLines.filter((x) => x.issues?.some((i: any) => i.code === 'PRODUCT_AMBIGUOUS')).length
        const ok = total - withIssues

        if (notFound) warnings.push(`Có ${notFound} dòng không map được sản phẩm.`)

        if (ambiguous) warnings.push(`Có ${ambiguous} dòng sản phẩm mơ hồ cần chọn thủ công.`)

        return {
            source: 'TPOIL',
            effectiveFrom: effectiveFrom.toISOString(),
            lines: previewLines,
            warnings,
            conflict,
            stats: { total, ok, withIssues, notFound, ambiguous },
        }
    }
    async updatePreviewLine(runId: string, rowNo: number, updateDto: any) {
        const artifact = await this.artifacts.getArtifact(runId, ARTIFACT_PRICE_PDF_PREVIEW)
        const preview = artifact?.content as any

        preview.lines.forEach((line: any) => {
            if (line.rowNo === rowNo) {
                line.productId = updateDto.productId
                line.issues = (line.issues || []).filter((i: any) => !i.code.startsWith('PRODUCT_'))
            }
        })

        const total = preview.lines.length
        const withIssues = preview.lines.filter((l: any) => l.issues.length > 0).length
        const ok = total - withIssues

        preview.stats = {
            ...preview.stats,
            total,
            withIssues,
            ok,
            notFound: preview.lines.filter((l: any) => l.issues.some((i: any) => i.code === 'PRODUCT_NOT_FOUND')).length,
            ambiguous: preview.lines.filter((l: any) => l.issues.some((i: any) => i.code === 'PRODUCT_AMBIGUOUS')).length,
        }
        await this.artifacts.upsertArtifact({
            runId,
            kind: ARTIFACT_PRICE_PDF_PREVIEW,
            content: preview,
        })

        return preview
    }

    private async getRegionMap() {
        const regions = await this.prisma.priceRegion.findMany({ select: { id: true, name: true } })
        return new Map(regions.map((r) => [r.name.toUpperCase(), r.id]))
    }

    private async getProductMap() {
        const products = await this.prisma.product.findMany({ select: { id: true, name: true } })
        return new Map(products.map((p) => [p.name.toUpperCase(), p.id]))
    }

    private async checkTimeConflict(effectiveFrom: Date) {
        const same = await this.prisma.priceBulletin.findFirst({
            where: { effectiveFrom, status: 'PUBLISHED' },
        })
        if (same) return { type: 'SAME_TIME', message: 'Đã có bảng giá đúng vào giờ này.' }

        const newer = await this.prisma.priceBulletin.findFirst({
            where: { effectiveFrom: { gt: effectiveFrom }, status: 'PUBLISHED' },
        })
        if (newer) return { type: 'BACKDATED', message: 'Bạn đang thêm giá cho một thời điểm trong quá khứ.' }

        return null
    }

    async getImportStatus(runId: string) {
        const run = await this.prisma.backgroundJobRun.findUnique({
            where: { id: runId },
            select: { id: true, status: true, metrics: true, error: true, startedAt: true, finishedAt: true },
        })
        if (!run) throw new BadRequestException('Không tìm thấy phiên làm việc')

        const artifact = await this.artifacts.getArtifact(runId, ARTIFACT_PRICE_PDF_PREVIEW)

        return {
            id: run.id,
            status: run.status,
            metrics: run.metrics,
            previewAvailable: !!artifact,
            error: run.error,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            isDone: run.status === 'SUCCESS',
            isFailed: run.status === 'FAILED',
        }
    }

    async getPreviewData(runId: string) {
        const a = await this.artifacts.getArtifact(runId, ARTIFACT_PRICE_PDF_PREVIEW)
        if (!a) throw new NotFoundException('Chưa có dữ liệu preview')
        console.log(a.content)
        return a.content
    }
}
