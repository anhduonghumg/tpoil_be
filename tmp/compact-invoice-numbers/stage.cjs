const fs = require('fs'), path = require('path'), crypto = require('crypto');
const root='D:/code/tpoil/frontend', out=__dirname;
const file='src/features/sales/ui/InvoiceIssueWorkspace.tsx', dest=path.join(root,file);
const before=fs.readFileSync(dest), source=before.toString('utf8');
function replace(s,a,b){if(!s.includes(a))throw Error('Missing expected source '+a);return s.replace(a,b)}
let next=replace(source,
'const discountPerUnit = (line: SalesInvoicePreview["lines"][number]) => Number(line.qty) ? String(Number((Number(line.discountAmount) / Number(line.qty)).toFixed(8))) : "0";',
`const compactDecimal = (value: string) => value.replace(/(\\.\\d*?[1-9])0+$|\\.0+$/, "$1");
const discountPerUnit = (line: SalesInvoicePreview["lines"][number]) => Number(line.qty) ? compactDecimal((Number(line.discountAmount) / Number(line.qty)).toFixed(8)) : "0";`);
next=replace(next,
'return edits[lineKey(line)] ?? { sourceLineNo: line.lineNo, salesOrderLineId: line.salesOrderLineId, salesDeliveryLineId: line.salesDeliveryLineId, qty: line.qty, discountUnitPrice: discountPerUnit(line) };',
'return edits[lineKey(line)] ?? { sourceLineNo: line.lineNo, salesOrderLineId: line.salesOrderLineId, salesDeliveryLineId: line.salesDeliveryLineId, qty: compactDecimal(line.qty), discountUnitPrice: discountPerUnit(line) };');
next=replace(next,
'setEdits(previous => ({ ...previous, [lineKey(line)]: { ...current(line), ...patch } }));',
'const cleanPatch = { ...patch, ...(patch.qty != null ? { qty: compactDecimal(patch.qty) } : {}), ...(patch.discountUnitPrice != null ? { discountUnitPrice: compactDecimal(patch.discountUnitPrice) } : {}) };\n    setEdits(previous => ({ ...previous, [lineKey(line)]: { ...current(line), ...cleanPatch } }));');
next=replace(next,'value={current(line).qty} min="0.000001" precision={6}', 'value={current(line).qty} formatter={compactDecimal} min="0.000001" precision={6}');
next=replace(next,'value={current(line).discountUnitPrice} max={line.unitPrice} precision={8}', 'value={current(line).discountUnitPrice} formatter={compactDecimal} max={line.unitPrice} precision={8}');
const staged=path.join(out,file);fs.mkdirSync(path.dirname(staged),{recursive:true});fs.writeFileSync(staged,next);
fs.writeFileSync(path.join(out,'manifest.json'),JSON.stringify([{file,hash:crypto.createHash('sha256').update(before).digest('hex')}],null,2));
console.log('Staged compact decimal display');
