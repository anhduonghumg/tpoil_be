const fs=require('fs'),crypto=require('crypto'),root='D:/code/tpoil/frontend',stage=__dirname;
const edits={
 'src/features/sales/types.ts': s=>s.replace('export type InvoiceLineEdit = { salesOrderLineId:', 'export type InvoiceLineEdit = { sourceLineNo?: number; salesOrderLineId:'),
 'src/features/sales/ui/InvoiceIssueWorkspace.tsx': s=>s.replace('salesDeliveryLineId?: string | null }) => `${line.salesOrderLineId}:${line.salesDeliveryLineId ?? ""}`;', 'salesDeliveryLineId?: string | null; sourceLineNo?: number; lineNo?: number }) => `${line.salesOrderLineId}:${line.salesDeliveryLineId ?? ""}:${line.sourceLineNo ?? line.lineNo ?? ""}`;').replace('return edits[lineKey(line)] ?? { salesOrderLineId:', 'return edits[lineKey(line)] ?? { sourceLineNo: line.lineNo, salesOrderLineId:'),
};
const manifest=[];
for(const [file,fn] of Object.entries(edits)){const original=fs.readFileSync(root+'/'+file,'utf8');const updated=fn(original);if(updated===original)throw Error('Missing replacement: '+file);fs.writeFileSync(stage+'/'+file,updated);manifest.push({file,hash:crypto.createHash('sha256').update(original).digest('hex')});}
fs.writeFileSync(stage+'/fix-manifest.json',JSON.stringify(manifest));
