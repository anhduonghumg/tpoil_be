import { createHash, X509Certificate, webcrypto } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { pdflibAddPlaceholder } from '@signpdf/placeholder-pdf-lib';
import * as asn1js from 'asn1js';
import { Certificate, ContentInfo, CryptoEngine, IssuerAndSerialNumber, SignedData } from 'pkijs';

export const sha256 = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex');
const cryptoEngine = new CryptoEngine({ name: 'node', crypto: webcrypto as any });
const arrayBuffer = (bytes: Uint8Array) => Uint8Array.from(bytes).buffer;

/** Locate only the server-created, fixed-size signature gap. */
export function signatureRange(pdf: Buffer) {
  const match = /\/ByteRange\s*\[\s*0\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(pdf.toString('latin1'));
  if (!match) throw new Error('PDF_SIGNATURE_RANGE_MISSING');
  const start = Number(match[1]),
    end = Number(match[2]),
    tail = Number(match[3]);
  if (
    start <= 0 ||
    end <= start ||
    end + tail !== pdf.length ||
    pdf[start] !== 60 ||
    pdf[end - 1] !== 62
  ) {
    throw new Error('PDF_SIGNATURE_RANGE_INVALID');
  }
  return { start, end, data: Buffer.concat([pdf.subarray(0, start), pdf.subarray(end)]) };
}

export async function preparePdf(pdf: Buffer, title: string) {
  const doc = await PDFDocument.load(pdf);
  pdflibAddPlaceholder({
    pdfDoc: doc,
    reason: title,
    name: '',
    contactInfo: '',
    location: '',
    signatureLength: 32768,
    appName: 'TPOIL',
  });
  const prepared = Buffer.from(await doc.save({ useObjectStreams: false }));
  const text = prepared.toString('latin1');
  const range = /\/ByteRange\s*\[\s*0\s+\/\*+\s+\/\*+\s+\/\*+\s*\]/.exec(text);
  if (!range) throw new Error('PDF_PLACEHOLDER_MISSING');
  const contents = text.indexOf('/Contents', range.index + range[0].length);
  const start = text.indexOf('<', contents),
    end = text.indexOf('>', start) + 1;
  if (contents < 0 || start < 0 || end <= start) throw new Error('PDF_CONTENTS_MISSING');
  prepared.fill(0x30, start + 1, end - 1);
  const value = `/ByteRange [0 ${start} ${end} ${prepared.length - end}]`;
  if (value.length > range[0].length) throw new Error('PDF_RANGE_TOO_LARGE');
  prepared.write(value.padEnd(range[0].length), range.index, 'ascii');
  signatureRange(prepared);
  return prepared;
}

/** Verify CMS against EXACT server bytes, then embed a detached CMS without rewriting PDF. */
export async function completePdf(prepared: Buffer, cms: Buffer, now = new Date()) {
  const range = signatureRange(prepared);
  const parsed = asn1js.fromBER(arrayBuffer(cms));
  if (parsed.offset !== cms.length) throw new Error('CMS_INVALID_ENCODING');
  const info = new ContentInfo({ schema: parsed.result });
  if (info.contentType !== '1.2.840.113549.1.7.2') throw new Error('CMS_SIGNED_DATA_REQUIRED');
  const signed = new SignedData({ schema: info.content });
  if (
    signed.signerInfos.length !== 1 ||
    signed.encapContentInfo.eContentType !== '1.2.840.113549.1.7.1'
  ) {
    throw new Error('CMS_SINGLE_DATA_SIGNER_REQUIRED');
  }
  // signCms may return encapsulated content. Compare it before detaching, otherwise
  // verification could accidentally validate a different document sent by the browser.
  if (signed.encapContentInfo.eContent) {
    const embedded = Buffer.from(signed.encapContentInfo.eContent.getValue());
    if (!embedded.equals(range.data)) throw new Error('CMS_DOCUMENT_MISMATCH');
    delete signed.encapContentInfo.eContent;
  }
  const sid = signed.signerInfos[0].sid;
  if (!(sid instanceof IssuerAndSerialNumber)) throw new Error('CMS_SIGNER_ID_UNSUPPORTED');
  const cert = signed.certificates?.find(
    (item): item is Certificate =>
      item instanceof Certificate &&
      item.serialNumber.isEqual(sid.serialNumber) &&
      item.issuer.isEqual(sid.issuer),
  );
  if (!cert) throw new Error('CMS_SIGNER_CERTIFICATE_MISSING');
  const x509 = new X509Certificate(Buffer.from(cert.toSchema().toBER(false)));
  if (now < new Date(x509.validFrom) || now > new Date(x509.validTo))
    throw new Error('CERTIFICATE_EXPIRED_OR_NOT_YET_VALID');
  const algorithm = signed.signerInfos[0].digestAlgorithm.algorithmId;
  const allowed = ['2.16.840.1.101.3.4.2.1', '2.16.840.1.101.3.4.2.2', '2.16.840.1.101.3.4.2.3'];
  if (!allowed.includes(algorithm)) throw new Error('CMS_SHA256_OR_STRONGER_REQUIRED');
  if (
    !(await signed.verify(
      { signer: 0, data: arrayBuffer(range.data), checkChain: false },
      cryptoEngine,
    ))
  ) {
    throw new Error('CMS_SIGNATURE_INVALID');
  }
  // A configured fingerprint pins authorized certificates. Without a pin, integrity
  // is verified, but CA trust and revocation are deliberately NOT claimed.
  const fingerprint = x509.fingerprint256.replace(/:/g, '').toLowerCase();
  const pins = (process.env.DOCUMENT_SIGNING_CERT_SHA256 || '')
    .split(',')
    .map((v) => v.replace(/[:\s]/g, '').toLowerCase())
    .filter(Boolean);
  if (pins.length && !pins.includes(fingerprint)) throw new Error('CERTIFICATE_NOT_ALLOWED');
  const detached = Buffer.from(
    new ContentInfo({ contentType: info.contentType, content: signed.toSchema() })
      .toSchema()
      .toBER(false),
  );
  const capacity = range.end - range.start - 2;
  if (detached.length * 2 > capacity) throw new Error('CMS_SIGNATURE_TOO_LARGE');
  const result = Buffer.from(prepared);
  result.write(detached.toString('hex').padEnd(capacity, '0'), range.start + 1, 'ascii');
  return {
    pdf: result,
    certificate: {
      subject: x509.subject,
      issuer: x509.issuer,
      serial: x509.serialNumber,
      fingerprintSha256: fingerprint,
      validFrom: x509.validFrom,
      validTo: x509.validTo,
      digestAlgorithm: algorithm,
      integrityVerified: true,
      trust: pins.length ? 'PINNED_CERTIFICATE' : 'NOT_CHECKED',
      revocation: 'NOT_CHECKED',
      timestamp: 'NOT_CHECKED',
    },
  };
}
