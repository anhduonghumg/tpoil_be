const fs=require('fs');let s=fs.readFileSync('tmp/invoice-workflow/check-page.cjs','utf8');
s=s.replace('const stubs={',`const stubs={
 '../ui/InvoiceBatchProgress':'export function InvoiceBatchHistory(){return null};export function InvoiceBatchProgressModal(){return null}',`);
fs.writeFileSync('tmp/invoice-worker/check-page.cjs',s);
