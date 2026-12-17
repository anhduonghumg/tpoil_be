import { BadRequestException, Body, Controller, HttpCode, Post, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import type { Response } from 'express'
import { memoryStorage } from 'multer'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { MisaReconciliationService, type LedgerInput } from './misa-reconciliation.service'
import { buildMisaCardWorkbook } from './misa-card.workbook'

type Uploaded = { originalname: string; size: number; buffer: Buffer }
type Form = { month?: string; key?: string; mapping?: string }
const VIEW = [PERMISSIONS.operations.view, PERMISSIONS.sales.reconcile, PERMISSIONS.sales.invoiceView]
/** Sổ MISA chỉ giữ trong bộ nhớ của request (multer memoryStorage), đối soát xong là bỏ. */
const LEDGER_FILE = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } })

/** Ghép sổ MISA gửi kèm (nếu có) thành đầu vào đối soát; không ghi file hay dữ liệu sổ xuống đâu cả. */
function ledgerInput(file: Uploaded | undefined, form: Form): LedgerInput | undefined {
    if (!file?.buffer?.length) return undefined
    let mapping: LedgerInput['mapping']
    if (form.mapping) {
        try {
            mapping = JSON.parse(form.mapping) as LedgerInput['mapping']
        } catch {
            throw new BadRequestException('Ghép mã hàng không hợp lệ.')
        }
    }
    return { buffer: file.buffer, fileName: Buffer.from(file.originalname, 'latin1').toString('utf8'), mapping }
}

/**
 * Đối soát hệ thống – MISA: người dùng chọn file "Sổ chi tiết vật tư hàng hóa" trên máy, mỗi lần xem / xuất Excel
 * gửi kèm file để đối soát ngay. Hệ thống không lưu file MISA.
 */
@Controller('misa-reconciliation')
@UseGuards(LoggedInGuard, PermissionsGuard)
export class MisaReconciliationController {
    constructor(private readonly service: MisaReconciliationService) {}

    @Post('overview')
    @HttpCode(200)
    @RequirePermissions(...VIEW)
    @UseInterceptors(LEDGER_FILE)
    overview(@UploadedFile() file: Uploaded | undefined, @Body() form: Form) {
        return this.service.overview(form.month ?? '', ledgerInput(file, form))
    }

    @Post('card')
    @HttpCode(200)
    @RequirePermissions(...VIEW)
    @UseInterceptors(LEDGER_FILE)
    card(@UploadedFile() file: Uploaded | undefined, @Body() form: Form) {
        return this.service.card(form.month ?? '', form.key ?? '', ledgerInput(file, form))
    }

    @Post('card.xlsx')
    @HttpCode(200)
    @RequirePermissions(...VIEW)
    @UseInterceptors(LEDGER_FILE)
    async cardExcel(@UploadedFile() file: Uploaded | undefined, @Body() form: Form, @Res() res: Response) {
        const month = form.month ?? ''
        const card = await this.service.card(month, form.key ?? '', ledgerInput(file, form))
        const buffer = await buildMisaCardWorkbook(card)
        const code = (card.summary.supplier.code || card.summary.supplier.name).replace(/[^\p{L}\p{N}._-]+/gu, '_')
        const fileName = `Kho_${code}_${card.summary.warehouse.code}_${month}.xlsx`
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`)
        res.end(buffer)
    }
}
