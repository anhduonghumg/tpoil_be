import * as forge from 'node-forge';
import { PDFDocument } from 'pdf-lib';
import { completePdf, preparePdf, sha256, signatureRange } from './pdf-signing';

const keys = forge.pki.rsa.generateKeyPair(2048);
function certificate(expired = false) {
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date('2020-01-01');
  cert.validity.notAfter = new Date(expired ? '2021-01-01' : '2040-01-01');
  const attrs = [{ name: 'commonName', value: 'Test signer' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return cert;
}
function sign(data: Buffer, detached = false, expired = false, weak = false) {
  const message = forge.pkcs7.createSignedData();
  const cert = certificate(expired);
  message.content = forge.util.createBuffer(data.toString('binary'));
  message.addCertificate(cert);
  message.addSigner({
    key: keys.privateKey,
    certificate: cert,
    digestAlgorithm: weak ? forge.pki.oids.sha1 : forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() },
    ],
  });
  message.sign({ detached });
  return Buffer.from(forge.asn1.toDer(message.toAsn1()).getBytes(), 'binary');
}

describe('PDF signing: server-owned PDF and cryptographic verification', () => {
  let prepared: Buffer;
  beforeAll(async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('Retail order 123');
    prepared = await preparePdf(Buffer.from(await pdf.save()), 'Order 123');
  });
  afterEach(() => {
    delete process.env.DOCUMENT_SIGNING_CERT_SHA256;
  });

  it('creates a readable preview and a stable ByteRange covering everything except the signature', async () => {
    expect((await PDFDocument.load(prepared)).getPageCount()).toBe(1);
    const range = signatureRange(prepared);
    expect(range.data.length).toBe(prepared.length - (range.end - range.start));
    expect(prepared.subarray(range.start + 1, range.end - 1).toString()).toMatch(/^0+$/);
  });
  it.each([true, false])(
    'verifies and embeds detached=%s CMS without altering signed bytes',
    async (detached) => {
      const range = signatureRange(prepared);
      const result = await completePdf(prepared, sign(range.data, detached));
      expect(signatureRange(result.pdf).data.equals(range.data)).toBe(true);
      expect(result.certificate.integrityVerified).toBe(true);
      expect(result.certificate.trust).toBe('NOT_CHECKED');
      expect(sha256(result.pdf)).not.toBe(sha256(prepared));
      // Re-verify the exact CMS extracted from the delivered PDF (padding removed via DER length).
      const hex = result.pdf.subarray(range.start + 1, range.end - 1).toString();
      const der = forge.asn1.fromDer(
        forge.util.createBuffer(Buffer.from(hex, 'hex').toString('binary')),
        { strict: false, parseAllBytes: false },
      );
      const cms = Buffer.from(forge.asn1.toDer(der).getBytes(), 'binary');
      expect((await completePdf(prepared, cms)).pdf.equals(result.pdf)).toBe(true);
    },
  );
  it('rejects a valid signature over another document', async () => {
    await expect(completePdf(prepared, sign(Buffer.from('different order')))).rejects.toThrow(
      'CMS_DOCUMENT_MISMATCH',
    );
    await expect(
      completePdf(prepared, sign(Buffer.from('different order'), true)),
    ).rejects.toThrow();
  });
  it('rejects tampered cryptographic signature bytes', async () => {
    const cms = sign(signatureRange(prepared).data, true);
    cms[cms.length - 1] ^= 1;
    await expect(completePdf(prepared, cms)).rejects.toThrow();
  });
  it('rejects expired certificates and SHA-1', async () => {
    const data = signatureRange(prepared).data;
    await expect(completePdf(prepared, sign(data, true, true))).rejects.toThrow(
      'CERTIFICATE_EXPIRED',
    );
    await expect(completePdf(prepared, sign(data, true, false, true))).rejects.toThrow(
      'CMS_SHA256_OR_STRONGER_REQUIRED',
    );
  });
  it('enforces configured certificate pins and records the actual verified signer', async () => {
    const cms = sign(signatureRange(prepared).data, true);
    const result = await completePdf(prepared, cms);
    process.env.DOCUMENT_SIGNING_CERT_SHA256 = result.certificate.fingerprintSha256;
    expect((await completePdf(prepared, cms)).certificate.trust).toBe('PINNED_CERTIFICATE');
    process.env.DOCUMENT_SIGNING_CERT_SHA256 = '00'.repeat(32);
    await expect(completePdf(prepared, cms)).rejects.toThrow('CERTIFICATE_NOT_ALLOWED');
  });
  it('rejects malformed CMS and trailing garbage', async () => {
    await expect(completePdf(prepared, Buffer.from('not cms'))).rejects.toThrow();
    const cms = sign(signatureRange(prepared).data, true);
    await expect(
      completePdf(prepared, Buffer.concat([cms, Buffer.from('garbage')])),
    ).rejects.toThrow('CMS_INVALID_ENCODING');
  });
});
