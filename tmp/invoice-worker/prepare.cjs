const fs=require('fs'),path=require('path'),crypto=require('crypto');
const root='D:/code/tpoil/frontend',stage=__dirname;
const files=['src/features/sales/types.ts','src/features/sales/api.ts','src/config/routes.ts','src/features/sales/page/SalesInvoicesPage.tsx','src/features/sales/ui/BulkInvoiceIssueModal.tsx'];
const manifest=[];
for(const file of files){const source=fs.readFileSync(root+'/'+file);fs.mkdirSync(path.dirname(stage+'/'+file),{recursive:true});fs.writeFileSync(stage+'/'+file,source);manifest.push({file,hash:crypto.createHash('sha256').update(source).digest('hex')});}
function edit(file,fn){const p=stage+'/'+file;fs.writeFileSync(p,fn(fs.readFileSync(p,'utf8')))}
edit('src/features/sales/types.ts',s=>s+`
export type InvoiceBatchItemState = { index: number; sourceNo: string; customerCode: string; status: "PENDING" | "RUNNING" | "DONE" | "FAILED" | "CANCELLED"; invoiceId?: string; invoiceNo?: string; attempts: number; error?: string };
export type InvoiceBatchRun = { id: string; status: "PENDING" | "PROCESSING" | "SUCCESS" | "FAILED"; generation: number; stopRequested: boolean; counts: { total: number; done: number; failed: number; pending: number; running: number; cancelled: number }; queuedAt: string; startedAt?: string; finishedAt?: string; error?: string; items?: InvoiceBatchItemState[] };
`);
edit('src/features/sales/api.ts',s=>s.replace('  SalesInvoicePreview,','  SalesInvoicePreview,\n  InvoiceBatchRun,').replace('export const SalesInvoicesApi = {',`export const SalesInvoicesApi = {
  createBatch: (data: { requestId: string; items: Array<{ source: InvoiceSource; overrideMissingPurchaseInvoice?: boolean }> }) => apiCall<ApiResponse<InvoiceBatchRun>>("salesInvoices.batchCreate", { data }).then(unwrap<InvoiceBatchRun>),
  batches: () => apiCall<ApiResponse<InvoiceBatchRun[]>>("salesInvoices.batches").then(unwrap<InvoiceBatchRun[]>),
  batch: (id: string) => apiCall<ApiResponse<InvoiceBatchRun>>("salesInvoices.batch", { params: { id } }).then(unwrap<InvoiceBatchRun>),
  stopBatch: (id: string) => apiCall<ApiResponse<InvoiceBatchRun>>("salesInvoices.batchStop", { params: { id } }).then(unwrap<InvoiceBatchRun>),
  retryBatch: (id: string) => apiCall<ApiResponse<InvoiceBatchRun>>("salesInvoices.batchRetry", { params: { id } }).then(unwrap<InvoiceBatchRun>),`));
edit('src/config/routes.ts',s=>s.replace('  salesInvoices: {',`  salesInvoices: {
    batchCreate: ["POST", "/sales-invoice-batches"] as RouteTuple,
    batches: ["GET", "/sales-invoice-batches"] as RouteTuple,
    batch: ["GET", "/sales-invoice-batches/:id"] as RouteTuple,
    batchStop: ["POST", "/sales-invoice-batches/:id/stop"] as RouteTuple,
    batchRetry: ["POST", "/sales-invoice-batches/:id/retry"] as RouteTuple,`));
edit('src/features/sales/page/SalesInvoicesPage.tsx',s=>s.replace('import { BulkInvoiceIssueModal }', 'import { InvoiceBatchHistory, InvoiceBatchProgressModal } from "../ui/InvoiceBatchProgress";\nimport { BulkInvoiceIssueModal }').replace('  const [batchRows, setBatchRows]', '  const [batchRunId, setBatchRunId] = useState<string>();\n  const [batchRows, setBatchRows]').replace('      {mobile ? <MobileActiveFilters', '      <InvoiceBatchHistory onOpen={setBatchRunId} />\n      {mobile ? <MobileActiveFilters').replace('<BulkInvoiceIssueModal rows={batchRows}', '<BulkInvoiceIssueModal rows={batchRows} onCreated={setBatchRunId}').replace('      <SalesInvoiceDrawer id=', '      {batchRunId ? <InvoiceBatchProgressModal id={batchRunId} onClose={() => setBatchRunId(undefined)} /> : null}\n      <SalesInvoiceDrawer id='));
fs.writeFileSync(stage+'/manifest.json',JSON.stringify(manifest));
console.log('Prepared guarded frontend worker integration');
