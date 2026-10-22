const fs=require('fs'),crypto=require('crypto'),root='D:/code/tpoil/frontend',stage=__dirname;
const edits={
 'src/features/sales/ui/InvoiceIssueWorkspace.tsx': s=>s.replace('<CommonTable tableKey="sales-invoices:edit-lines"','<CommonTable<SalesInvoicePreview["lines"][number]> tableKey="sales-invoices:edit-lines"').replace('      {error ? <Modal open title="Chưa phát hành được"', '      {false ? <Modal open title="Chưa phát hành được"').replace('<IssueInvoiceModal open loading={busy}', '<IssueInvoiceModal open error={error} loading={busy}'),
 'src/features/sales/ui/IssueInvoiceModal.tsx': s=>s.replace('  confirmText,\n', '  confirmText,\n  error,\n').replace('  confirmText?: string;', '  confirmText?: string;\n  error?: string;').replace('      <div className="issue-head">', '      {error ? <Alert type="error" showIcon message={error} className="issue-alert" /> : null}\n      <div className="issue-head">'),
};
const manifest=[];
for(const [file,fn] of Object.entries(edits)){const original=fs.readFileSync(root+'/'+file,'utf8');fs.writeFileSync(stage+'/'+file,fn(original));manifest.push({file,hash:crypto.createHash('sha256').update(original).digest('hex')});}
fs.writeFileSync(stage+'/fix-manifest.json',JSON.stringify(manifest));
