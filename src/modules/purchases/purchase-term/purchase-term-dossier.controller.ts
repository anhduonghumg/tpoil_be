import { Body, Controller, Delete, Param, ParseIntPipe, Patch, Post, Req, UploadedFiles, UseInterceptors } from '@nestjs/common'
import { FilesInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import type { Request } from 'express'
import { UpdateTermDossierItemDto, UploadTermDossierFilesDto } from './dto/term-dossier.dto'
import { PurchaseTermDossierService } from './purchase-term-dossier.service'

@Controller('purchase-terms')
export class PurchaseTermDossierController {
    constructor(private readonly service: PurchaseTermDossierService) {}

    private actorId(req: Request) {
        return (req as any).user?.id as string | undefined
    }

    @Post(':orderId/dossier/:itemNo/files')
    @UseInterceptors(FilesInterceptor('files', 10, { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
    upload(
        @Param('orderId') orderId: string,
        @Param('itemNo', ParseIntPipe) itemNo: number,
        @UploadedFiles() files: Express.Multer.File[],
        @Body() dto: UploadTermDossierFilesDto,
        @Req() req: Request,
    ) {
        return this.service.uploadFiles(orderId, itemNo, files, dto.note, this.actorId(req))
    }

    @Delete(':orderId/dossier/files/:fileId')
    deleteFile(@Param('orderId') orderId: string, @Param('fileId') fileId: string) {
        return this.service.deleteFile(orderId, fileId)
    }

    @Patch(':orderId/dossier/:itemNo')
    updateItem(
        @Param('orderId') orderId: string,
        @Param('itemNo', ParseIntPipe) itemNo: number,
        @Body() dto: UpdateTermDossierItemDto,
        @Req() req: Request,
    ) {
        return this.service.updateItem(orderId, itemNo, dto, this.actorId(req))
    }
}
