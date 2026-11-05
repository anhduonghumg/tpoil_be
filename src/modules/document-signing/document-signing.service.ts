import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SigningDocument } from '@prisma/client';
import { preparePdf, completePdf, sha256, signatureRange } from './pdf-signing';

export const signingMetadata = {
  id: true,
  title: true,
  provider: true,
  status: true,
  sourceHash: true,
  preparedHash: true,
  signedHash: true,
  certificate: true,
  createdById: true,
  completedById: true,
  createdAt: true,
  completedAt: true,
  expiresAt: true,
} satisfies Prisma.SigningDocumentSelect;

@Injectable()
export class DocumentSigningService {
  configuration() {
    return {
      provider: 'VNPT',
      licenseKey: process.env.VNPT_SIGNING_LICENSE_KEY || '',
      configured: Boolean(process.env.VNPT_SIGNING_LICENSE_KEY),
      downloadUrl: 'https://smartca.vnpt.vn/download',
    };
  }

  async prepare(
    tx: Prisma.TransactionClient,
    input: {
      sourceType: string;
      sourceId: string;
      sourceHash: string;
      title: string;
      pdf: Buffer;
      userId: string;
    },
  ) {
    if (!this.configuration().configured)
      throw new BadRequestException({
        code: 'VNPT_SIGNING_NOT_CONFIGURED',
        message: 'Chưa cấu hình license VNPT-CA Plugin cho tên miền hệ thống.',
      });
    if (input.pdf.length > 8 * 1024 * 1024) throw new BadRequestException('SIGNING_PDF_TOO_LARGE');
    const pdf = await preparePdf(input.pdf, input.title);
    const row = await tx.signingDocument.create({
      data: {
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        sourceHash: input.sourceHash,
        title: input.title,
        preparedPdf: new Uint8Array(pdf),
        preparedHash: sha256(pdf),
        createdById: input.userId,
        expiresAt: new Date(Date.now() + 30 * 60_000),
      },
      select: signingMetadata,
    });
    return { ...row, dataToSign: signatureRange(pdf).data.toString('base64') };
  }

  async get(tx: Prisma.TransactionClient, sourceType: string, sourceId: string, id: string) {
    const row = await tx.signingDocument.findFirst({ where: { id, sourceType, sourceId } });
    if (!row) throw new NotFoundException('SIGNING_DOCUMENT_NOT_FOUND');
    return row;
  }

  async complete(
    tx: Prisma.TransactionClient,
    row: SigningDocument,
    cms: Buffer,
    sourceHash: string,
    userId: string,
  ) {
    if (row.createdById !== userId)
      throw new ForbiddenException('SIGNING_SESSION_OWNED_BY_ANOTHER_USER');
    if (row.status === 'SIGNED') {
      if (row.cmsHash !== sha256(cms))
        throw new ConflictException('SIGNING_DOCUMENT_ALREADY_SIGNED');
      return tx.signingDocument.findUnique({ where: { id: row.id }, select: signingMetadata });
    }
    if (row.expiresAt.getTime() < Date.now())
      throw new ConflictException('SIGNING_SESSION_EXPIRED');
    if (row.sourceHash !== sourceHash)
      throw new ConflictException({
        code: 'SIGNING_SOURCE_CHANGED',
        message: 'Nội dung đơn đã thay đổi. Vui lòng tạo bản ký mới.',
      });
    if (sha256(row.preparedPdf) !== row.preparedHash)
      throw new ConflictException('SIGNING_PDF_CHECKSUM_MISMATCH');
    let result: Awaited<ReturnType<typeof completePdf>>;
    try {
      result = await completePdf(Buffer.from(row.preparedPdf), cms);
    } catch (error) {
      throw new BadRequestException({
        code: 'SIGNATURE_VERIFICATION_FAILED',
        message: `Không xác minh được chữ ký: ${error instanceof Error ? error.message : 'INVALID_CMS'}`,
      });
    }
    const updated = await tx.signingDocument.updateMany({
      where: { id: row.id, status: 'PREPARED' },
      data: {
        status: 'SIGNED',
        signedPdf: new Uint8Array(result.pdf),
        signedHash: sha256(result.pdf),
        cmsHash: sha256(cms),
        certificate: result.certificate,
        completedById: userId,
        completedAt: new Date(),
      },
    });
    if (updated.count !== 1) throw new ConflictException('SIGNING_DOCUMENT_ALREADY_SIGNED');
    return tx.signingDocument.findUnique({ where: { id: row.id }, select: signingMetadata });
  }
}
