import { DocumentSigningService } from './document-signing.service';
import { sha256 } from './pdf-signing';

describe('Document signing lifecycle', () => {
  const service = new DocumentSigningService();
  const row: any = {
    id: 'doc',
    status: 'PREPARED',
    createdById: 'alice',
    sourceHash: 'original',
    expiresAt: new Date(Date.now() + 60_000),
    preparedPdf: Buffer.from('pdf'),
    preparedHash: sha256('pdf'),
  };
  const tx: any = {
    signingDocument: { findUnique: jest.fn().mockResolvedValue({ id: 'doc', status: 'SIGNED' }) },
  };
  it('binds completion to the initiating user', async () => {
    await expect(service.complete(tx, row, Buffer.from('cms'), 'original', 'bob')).rejects.toThrow(
      'SIGNING_SESSION_OWNED_BY_ANOTHER_USER',
    );
  });
  it('rejects changes and expired attempts before accepting a CMS', async () => {
    await expect(service.complete(tx, row, Buffer.from('cms'), 'changed', 'alice')).rejects.toThrow(
      'Nội dung đơn đã thay đổi',
    );
    await expect(
      service.complete(
        tx,
        { ...row, expiresAt: new Date(0) },
        Buffer.from('cms'),
        'original',
        'alice',
      ),
    ).rejects.toThrow('SIGNING_SESSION_EXPIRED');
  });
  it('allows an identical network retry and refuses replacement of a signed artifact', async () => {
    const signed = { ...row, status: 'SIGNED', cmsHash: sha256('cms') };
    await expect(
      service.complete(tx, signed, Buffer.from('cms'), 'original', 'alice'),
    ).resolves.toEqual({ id: 'doc', status: 'SIGNED' });
    await expect(
      service.complete(tx, signed, Buffer.from('other'), 'original', 'alice'),
    ).rejects.toThrow('SIGNING_DOCUMENT_ALREADY_SIGNED');
  });
  it('rejects a corrupted stored PDF', async () => {
    await expect(
      service.complete(
        tx,
        { ...row, preparedHash: 'bad' },
        Buffer.from('cms'),
        'original',
        'alice',
      ),
    ).rejects.toThrow('SIGNING_PDF_CHECKSUM_MISMATCH');
  });
  it('does not create artifacts without VNPT domain configuration', async () => {
    const saved = process.env.VNPT_SIGNING_LICENSE_KEY;
    delete process.env.VNPT_SIGNING_LICENSE_KEY;
    try {
      await expect(service.prepare(tx, {} as any)).rejects.toThrow('Chưa cấu hình license');
    } finally {
      if (saved) process.env.VNPT_SIGNING_LICENSE_KEY = saved;
    }
  });
});
