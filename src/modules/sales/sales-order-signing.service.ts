import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SalesOrderKind } from '@prisma/client';
import { PrismaService } from 'src/infra/prisma/prisma.service';
import {
  DocumentSigningService,
  signingMetadata,
} from '../document-signing/document-signing.service';
import { sha256 } from '../document-signing/pdf-signing';
import { SalesOrderPrintService } from './sales-order-print.service';
import { renderSalesOrderPrintHtml } from './templates/sales-order-print.template';

const SOURCE = 'SALES_ORDER_RETAIL';
const NON_SIGNABLE = new Set(['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'CANCELLED']);

@Injectable()
export class SalesOrderSigningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly print: SalesOrderPrintService,
    private readonly signing: DocumentSigningService,
  ) {}

  private async snapshot(db: Prisma.TransactionClient, id: string, lock = false) {
    if (lock) await db.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${id}::uuid FOR UPDATE`;
    const order = await db.salesOrder.findUnique({
      where: { id },
      select: { kind: true, status: true },
    });
    if (!order) throw new NotFoundException('SALES_ORDER_NOT_FOUND');
    if (order.kind !== SalesOrderKind.SINGLE)
      throw new BadRequestException('SIGNING_ONLY_RETAIL_ORDER_SUPPORTED');
    const data = await this.print.buildPrintData(id, db);
    return { data, hash: sha256(JSON.stringify(data)), canSign: !NON_SIGNABLE.has(order.status) };
  }

  async list(id: string) {
    const snapshot = await this.snapshot(this.prisma, id);
    const rows = await this.prisma.signingDocument.findMany({
      where: { sourceType: SOURCE, sourceId: id },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: signingMetadata,
    });
    return {
      configuration: this.signing.configuration(),
      canSign: snapshot.canSign,
      documents: rows.map((row) => ({
        ...row,
        stale: row.sourceHash !== snapshot.hash,
        expired: row.status !== 'SIGNED' && row.expiresAt.getTime() < Date.now(),
      })),
    };
  }

  async prepare(id: string, userId: string) {
    const snapshot = await this.snapshot(this.prisma, id);
    if (!snapshot.canSign) throw new BadRequestException('SIGNING_REQUIRES_APPROVED_ORDER');
    if (!this.signing.configuration().configured)
      throw new BadRequestException({
        code: 'VNPT_SIGNING_NOT_CONFIGURED',
        message: 'Chưa cấu hình license VNPT-CA Plugin cho tên miền hệ thống.',
      });
    const pdf = await this.print.renderMergedPdf([renderSalesOrderPrintHtml(snapshot.data)]);
    return this.prisma.$transaction(
      async (tx) => {
        const current = await this.snapshot(tx, id, true);
        if (!current.canSign || current.hash !== snapshot.hash)
          throw new ConflictException('SIGNING_SOURCE_CHANGED');
        const existing = await tx.signingDocument.findFirst({
          where: {
            sourceType: SOURCE,
            sourceId: id,
            sourceHash: snapshot.hash,
            status: 'SIGNED',
          },
          select: { id: true },
        });
        if (existing)
          throw new ConflictException({
            code: 'DOCUMENT_ALREADY_SIGNED',
            message: 'Nội dung đơn hiện tại đã có bản ký. Vui lòng mở bản đã ký.',
          });
        return this.signing.prepare(tx, {
          sourceType: SOURCE,
          sourceId: id,
          sourceHash: snapshot.hash,
          title: `Đơn đặt hàng ${snapshot.data.orderNo}`,
          pdf,
          userId,
        });
      },
      { timeout: 20_000 },
    );
  }

  async complete(id: string, documentId: string, cms: Buffer, userId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const snapshot = await this.snapshot(tx, id, true);
        const row = await this.signing.get(tx, SOURCE, id, documentId);
        if (!snapshot.canSign && row.status !== 'SIGNED')
          throw new ConflictException('SIGNING_REQUIRES_APPROVED_ORDER');
        if (row.status !== 'SIGNED') {
          const otherSigned = await tx.signingDocument.findFirst({
            where: {
              sourceType: SOURCE,
              sourceId: id,
              sourceHash: snapshot.hash,
              status: 'SIGNED',
              id: { not: row.id },
            },
            select: { id: true },
          });
          if (otherSigned) throw new ConflictException('DOCUMENT_ALREADY_SIGNED');
        }
        return this.signing.complete(tx, row, cms, snapshot.hash, userId);
      },
      { timeout: 20_000 },
    );
  }

  async file(id: string, documentId: string, signed: boolean) {
    const row = await this.signing.get(this.prisma, SOURCE, id, documentId);
    const bytes = signed ? row.signedPdf : row.preparedPdf;
    if (!bytes) throw new NotFoundException('SIGNED_PDF_NOT_FOUND');
    return {
      buffer: Buffer.from(bytes),
      filename: `don-dat-hang-${documentId}${signed ? '-da-ky' : ''}.pdf`,
    };
  }
}
