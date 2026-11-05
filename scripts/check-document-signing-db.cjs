// Optional local integration check: all test rows are rolled back, including on failure.
// Run after `npm run build` and applying the signing migration.
require('dotenv').config({ quiet: true });
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { PDFDocument } = require('pdf-lib');
const forge = require('node-forge');
const {
  DocumentSigningService,
} = require('../dist/modules/document-signing/document-signing.service');
const { sha256 } = require('../dist/modules/document-signing/pdf-signing');
const db = new PrismaClient();
const service = new DocumentSigningService();
const sourceId = randomUUID(),
  actorId = randomUUID();
const rollback = new Error('ROLL_BACK_SIGNING_CHECK');

(async () => {
  process.env.VNPT_SIGNING_LICENSE_KEY = 'self-test-only-never-used-with-plugin';
  delete process.env.DOCUMENT_SIGNING_CERT_SHA256;
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('SELF TEST - not a business document');
  const pdfBytes = Buffer.from(await pdf.save());
  try {
    await db.$transaction(
      async (tx) => {
        const attempt = await service.prepare(tx, {
          sourceType: 'SELF_TEST',
          sourceId,
          sourceHash: sha256('source'),
          title: 'Self test',
          pdf: pdfBytes,
          userId: actorId,
        });
        const keys = forge.pki.rsa.generateKeyPair(2048),
          cert = forge.pki.createCertificate();
        cert.publicKey = keys.publicKey;
        cert.serialNumber = '01';
        cert.validity.notBefore = new Date(Date.now() - 60_000);
        cert.validity.notAfter = new Date(Date.now() + 3600_000);
        cert.setSubject([{ name: 'commonName', value: 'SELF TEST' }]);
        cert.setIssuer(cert.subject.attributes);
        cert.sign(keys.privateKey, forge.md.sha256.create());
        const message = forge.pkcs7.createSignedData();
        message.content = forge.util.createBuffer(
          Buffer.from(attempt.dataToSign, 'base64').toString('binary'),
        );
        message.addCertificate(cert);
        message.addSigner({
          key: keys.privateKey,
          certificate: cert,
          digestAlgorithm: forge.pki.oids.sha256,
          authenticatedAttributes: [
            { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
            { type: forge.pki.oids.messageDigest },
          ],
        });
        message.sign({ detached: true });
        const cms = Buffer.from(forge.asn1.toDer(message.toAsn1()).getBytes(), 'binary');
        const row = await service.get(tx, 'SELF_TEST', sourceId, attempt.id);
        const signed = await service.complete(tx, row, cms, sha256('source'), actorId);
        assert.equal(signed.status, 'SIGNED');
        const stored = await service.get(tx, 'SELF_TEST', sourceId, attempt.id);
        assert.equal(sha256(stored.signedPdf), signed.signedHash);
        assert.equal(stored.completedById, actorId);
        assert.equal(stored.certificate.integrityVerified, true);
        const retry = await service.complete(tx, stored, cms, sha256('source'), actorId);
        assert.equal(retry.id, signed.id);
        await assert.rejects(() => service.get(tx, 'OTHER_SOURCE', sourceId, attempt.id));
        throw rollback;
      },
      { timeout: 30_000 },
    );
  } catch (error) {
    if (error !== rollback) throw error;
  }
  assert.equal(await db.signingDocument.count({ where: { sourceType: 'SELF_TEST', sourceId } }), 0);
  console.log(
    'DB signing integration passed: prepare, CMS verify, immutable PDF/hash, actor, idempotent retry, source isolation, transaction rollback.',
  );
})()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
