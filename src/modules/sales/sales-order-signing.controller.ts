import {
  BadRequestException,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Request, Response } from 'express';
import { LoggedInGuard } from '../auth/guards/logged-in.guard';
import { PermissionsGuard } from 'src/common/auth/permissions.guard';
import { RequirePermissions } from 'src/common/auth/permissions.decorator';
import { PERMISSIONS } from 'src/common/auth/permissions.constant';
import { SalesOrderSigningService } from './sales-order-signing.service';

function userId(req: Request): string {
  const id = (req.session as any)?.auth?.userId;
  if (typeof id !== 'string' || !id) throw new BadRequestException('SIGNING_USER_REQUIRED');
  return id;
}

@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('sales-orders/:id/signing-documents')
export class SalesOrderSigningController {
  constructor(private readonly service: SalesOrderSigningService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.sales.view)
  list(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.list(id);
  }

  @Post()
  @RequirePermissions(PERMISSIONS.sales.sign)
  prepare(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.service.prepare(id, userId(req));
  }

  @Post(':documentId/complete')
  @RequirePermissions(PERMISSIONS.sales.sign)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 12 * 1024 * 1024, files: 1 },
    }),
  )
  complete(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: Request,
  ) {
    if (!file?.buffer?.length) throw new BadRequestException('SIGNATURE_CMS_REQUIRED');
    return this.service.complete(id, documentId, file.buffer, userId(req));
  }

  @Get(':documentId/preview')
  @RequirePermissions(PERMISSIONS.sales.view)
  async preview(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Res() res: Response,
  ) {
    return this.send(id, documentId, false, res);
  }

  @Get(':documentId/pdf')
  @RequirePermissions(PERMISSIONS.sales.view)
  async pdf(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Res() res: Response,
  ) {
    return this.send(id, documentId, true, res);
  }

  private async send(id: string, documentId: string, signed: boolean, res: Response) {
    const file = await this.service.file(id, documentId, signed);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `inline; filename="${file.filename}"`);
    res.end(file.buffer);
  }
}
