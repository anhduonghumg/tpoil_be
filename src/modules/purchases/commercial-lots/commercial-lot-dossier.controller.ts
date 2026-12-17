import { Body, Controller, Delete, Param, ParseIntPipe, Patch, Post, Req, UploadedFile, UploadedFiles, UseInterceptors, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import type { Request } from 'express'
import { UpdateTermDossierItemDto, UploadTermDossierFilesDto } from '../purchase-term/dto/term-dossier.dto'
import { CommercialLotDossierService } from './commercial-lot-dossier.service'

@UseGuards(LoggedInGuard, PermissionsGuard)
/** Hồ sơ đơn mua thương mại lô (4 mục), cùng API với hồ sơ TERM. */
@Controller('commercial-lot-purchases')
export class CommercialLotDossierController {
    constructor(private readonly service: CommercialLotDossierService) {}

    private actorId(req: Request) {
        return (req as any).user?.id as string | undefined
    }

    @Post(':orderId/dossier/:itemNo/files')
    @RequirePermissions(PERMISSIONS.purchases.update)
    @UseInterceptors(FilesInterceptor('files', 10, { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
    upload(
        @Param('orderId', ParseUUIDPipe) orderId: string,
        @Param('itemNo', ParseIntPipe) itemNo: number,
        @UploadedFiles() files: Express.Multer.File[],
        @Body() dto: UploadTermDossierFilesDto,
        @Req() req: Request,
    ) {
        return this.service.uploadFiles(orderId, itemNo, files, dto.note, this.actorId(req))
    }

    /** Thay file: giữ chỗ trong mục, file cũ vào thùng rác Drive. */
    @Post(':orderId/dossier/files/:fileId/replace')
    @RequirePermissions(PERMISSIONS.purchases.update)
    @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
    replaceFile(
        @Param('orderId', ParseUUIDPipe) orderId: string,
        @Param('fileId', ParseUUIDPipe) fileId: string,
        @UploadedFile() file: Express.Multer.File,
        @Req() req: Request,
    ) {
        return this.service.replaceFile(orderId, fileId, file, this.actorId(req))
    }

    @Delete(':orderId/dossier/files/:fileId')
    @RequirePermissions(PERMISSIONS.purchases.update)
    deleteFile(@Param('orderId', ParseUUIDPipe) orderId: string, @Param('fileId', ParseUUIDPipe) fileId: string) {
        return this.service.deleteFile(orderId, fileId)
    }

    @Patch(':orderId/dossier/:itemNo')
    @RequirePermissions(PERMISSIONS.purchases.update)
    updateItem(
        @Param('orderId', ParseUUIDPipe) orderId: string,
        @Param('itemNo', ParseIntPipe) itemNo: number,
        @Body() dto: UpdateTermDossierItemDto,
        @Req() req: Request,
    ) {
        return this.service.updateItem(orderId, itemNo, dto, this.actorId(req))
    }
}
