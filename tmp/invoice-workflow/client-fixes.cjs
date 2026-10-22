const fs=require('fs'),crypto=require('crypto'),root='D:/code/tpoil/frontend',stage=__dirname;
const edits={
 'src/features/sales/ui/InvoiceIssueWorkspace.tsx': s=>s.replace('import { IssueInvoiceModal }','import { invoiceRequestId } from "../invoice-request-id";\nimport { IssueInvoiceModal }').replaceAll('crypto.randomUUID()', 'invoiceRequestId()').replace(/      \{false \? <Modal open title="Chưa phát hành được"[^\n]+\n/, ''),
 'src/features/sales/ui/BulkInvoiceIssueModal.tsx': s=>s.replace('import { SalesInvoicesApi }','import { invoiceRequestId } from "../invoice-request-id";\nimport { SalesInvoicesApi }').replaceAll('crypto.randomUUID()', 'invoiceRequestId()'),
};
const manifest=[];
for(const [file,fn] of Object.entries(edits)){const original=fs.readFileSync(root+'/'+file,'utf8');fs.writeFileSync(stage+'/'+file,fn(original));manifest.push({file,hash:crypto.createHash('sha256').update(original).digest('hex')});}
const file='src/features/sales/invoice-request-id.ts';
fs.writeFileSync(stage+'/'+file,`// crypto.randomUUID requires HTTPS; the ERP also runs on LAN HTTP on iPhones.
export function invoiceRequestId() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
  return \x60\x24{hex.slice(0, 8)}-\x24{hex.slice(8, 12)}-\x24{hex.slice(12, 16)}-\x24{hex.slice(16, 20)}-\x24{hex.slice(20)}\x60;
}
`);
manifest.push({file,hash:null});
fs.writeFileSync(stage+'/fix-manifest.json',JSON.stringify(manifest));
