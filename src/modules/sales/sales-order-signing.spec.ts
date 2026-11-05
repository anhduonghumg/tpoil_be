import { SalesOrderSigningService } from './sales-order-signing.service';
import { DocumentSigningService } from '../document-signing/document-signing.service';
import { PrismaService } from 'src/infra/prisma/prisma.service';
import { SalesOrderPrintService } from './sales-order-print.service';
import { sha256 } from '../document-signing/pdf-signing';
import type { SalesOrderPrintData } from './templates/sales-order-print.types';

describe('Retail order signing adapter', () => {
  const data: SalesOrderPrintData = {
    variant: 'RETAIL',
    orderNo: 'BH001',
    lines: [],
    paymentPlans: [],
    orderDate: new Date(),
    totalAmount: 0,
    buyerName: 'Buyer',
    buyerAddress: 'Address',
    buyerTaxCode: '123',
    sellerName: 'Seller',
    uomText: 'lit',
    paymentMethodText: 'Chuyển khoản',
    paymentTermType: 'SAME_DAY',
    receiveDateText: 'Today',
  };
  const db = {
    salesOrder: { findUnique: jest.fn() },
    $queryRaw: jest.fn(),
    signingDocument: { findMany: jest.fn(), findFirst: jest.fn() },
    $transaction: jest.fn(),
  };
  const print = { buildPrintData: jest.fn(), renderMergedPdf: jest.fn() };
  const signing = {
    configuration: jest.fn(),
    prepare: jest.fn(),
    get: jest.fn(),
    complete: jest.fn(),
  };
  const service = new SalesOrderSigningService(
    db as unknown as PrismaService,
    print as unknown as SalesOrderPrintService,
    signing as unknown as DocumentSigningService,
  );
  beforeEach(() => {
    jest.resetAllMocks();
    db.salesOrder.findUnique.mockResolvedValue({ kind: 'SINGLE', status: 'CONFIRMED' });
    db.signingDocument.findFirst.mockResolvedValue(null);
    print.buildPrintData.mockResolvedValue(data);
    print.renderMergedPdf.mockResolvedValue(Buffer.from('pdf'));
    signing.configuration.mockReturnValue({ configured: true });
    db.$transaction.mockImplementation((callback: (tx: typeof db) => unknown) => callback(db));
  });
  it.each(['LOT', 'DAY_TRADE'])('does not enable signing for %s', async (kind) => {
    db.salesOrder.findUnique.mockResolvedValue({ kind, status: 'CONFIRMED' });
    await expect(service.prepare('order', 'alice')).rejects.toThrow(
      'SIGNING_ONLY_RETAIL_ORDER_SUPPORTED',
    );
  });
  it.each(['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'CANCELLED'])(
    'rejects %s orders',
    async (status) => {
      db.salesOrder.findUnique.mockResolvedValue({ kind: 'SINGLE', status });
      await expect(service.prepare('order', 'alice')).rejects.toThrow(
        'SIGNING_REQUIRES_APPROVED_ORDER',
      );
      expect(print.renderMergedPdf).not.toHaveBeenCalled();
    },
  );
  it('rechecks source content under a row lock after rendering', async () => {
    print.buildPrintData
      .mockResolvedValueOnce(data)
      .mockResolvedValueOnce({ ...data, orderNo: 'changed' });
    await expect(service.prepare('order', 'alice')).rejects.toThrow('SIGNING_SOURCE_CHANGED');
    expect(db.$queryRaw).toHaveBeenCalled();
    expect(signing.prepare).not.toHaveBeenCalled();
  });
  it('prepares only the expected source and prevents duplicate signed content', async () => {
    await service.prepare('order', 'alice');
    expect(signing.prepare).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        sourceType: 'SALES_ORDER_RETAIL',
        sourceId: 'order',
        sourceHash: sha256(JSON.stringify(data)),
        userId: 'alice',
      }),
    );
    db.signingDocument.findFirst.mockResolvedValue({ id: 'signed' });
    await expect(service.prepare('order', 'alice')).rejects.toThrow(
      'Nội dung đơn hiện tại đã có bản ký',
    );
  });
  it('marks historical PDFs stale without rewriting the stored artifact', async () => {
    db.signingDocument.findMany.mockResolvedValue([
      { id: 'old', sourceHash: 'old', status: 'SIGNED', expiresAt: new Date(0) },
    ]);
    expect((await service.list('order')).documents[0].stale).toBe(true);
    signing.get.mockResolvedValue({ signedPdf: Buffer.from('immutable signed bytes') });
    expect((await service.file('order', 'old', true)).buffer.toString()).toBe(
      'immutable signed bytes',
    );
    expect(print.renderMergedPdf).not.toHaveBeenCalled();
  });
  it('refuses a second pending session after another session signed the same content', async () => {
    signing.get.mockResolvedValue({ id: 'second', status: 'PREPARED' });
    db.signingDocument.findFirst.mockResolvedValue({ id: 'first-signed' });
    await expect(service.complete('order', 'second', Buffer.from('cms'), 'alice')).rejects.toThrow(
      'DOCUMENT_ALREADY_SIGNED',
    );
    expect(signing.complete).not.toHaveBeenCalled();
  });
});
