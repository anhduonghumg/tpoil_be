const fs=require('fs'),p=__dirname+'/src/';
function edit(f,fn){fs.writeFileSync(p+f,fn(fs.readFileSync(p+f,'utf8')))}
edit('features/sales/page/SalesInvoicesPage.tsx',s=>{
  s=s.replace('import { Alert, Button,','import { Alert, Button, Checkbox,');
  s=s.replace('import { formatMoney,', 'import { BulkInvoiceIssueModal } from "../ui/BulkInvoiceIssueModal";\nimport { useCan } from "../../../shared/authz/useCan";\nimport { formatMoney,');
  s=s.replace('  const mobile = useIsMobile();','  const mobile = useIsMobile();\n  const { can } = useCan();\n  const canIssue = can("sales.invoice.issue");\n  const [selected, setSelected] = useState<UnissuedInvoiceSource[]>([]);\n  const [batchRows, setBatchRows] = useState<UnissuedInvoiceSource[]>();');
  s=s.replace('  const changeTab = (key: string) => {','  const changeTab = (key: string) => { setSelected([]);');
  s=s.replace('<Button size="small" type="primary" onClick={() => setIssuingRow(row)}>','<Button size="small" type="primary" disabled={!canIssue} onClick={() => setIssuingRow(row)}>');
  s=s.replace('      description={<><span>{orderNo}</span>', '      description={<>{source && canIssue ? <Checkbox aria-label={`Chọn ${orderNo}`} checked={selected.some(item => item.id === source.id)} onChange={event => setSelected(previous => event.target.checked ? [...previous.filter(item => item.id !== source.id), source] : previous.filter(item => item.id !== source.id))} /> : null}<span>{orderNo}</span>');
  s=s.replace('<Button size="small" type="primary" onClick={() => setIssuingRow(source)}>','<Button size="small" type="primary" disabled={!canIssue} onClick={() => setIssuingRow(source)}>');
  s=s.replace('      {mobile ? <MobileActiveFilters', '      {isUnissued && canIssue ? <Space wrap><Button size="small" type="primary" disabled={!selected.length} onClick={() => setBatchRows([...selected])}>Xuất hàng loạt ({selected.length})</Button>{selected.length ? <Button size="small" type="text" onClick={() => setSelected([])}>Bỏ chọn</Button> : null}</Space> : null}\n      {mobile ? <MobileActiveFilters');
  s=s.replace('tableKey="sales-invoices:unissued" toolbar=', 'tableKey="sales-invoices:unissued" rowSelection={canIssue ? { selectedRowKeys: selected.map(row => row.id), preserveSelectedRowKeys: true, onChange: (keys) => { const records = new Map([...selected, ...(unissuedQuery.data?.items ?? [])].map(row => [row.id, row])); setSelected(keys.map(key => records.get(String(key))).filter((row): row is UnissuedInvoiceSource => Boolean(row))); } } : undefined} toolbar=');
  s=s.replace('      <SalesInvoiceDrawer id=', '      {batchRows ? <BulkInvoiceIssueModal rows={batchRows} onClose={() => { setBatchRows(undefined); setSelected([]); }} /> : null}\n      <SalesInvoiceDrawer id=');
  return s;
});
edit('features/sales/ui/SalesInvoiceDrawer.tsx',s=>s.replace('          <Descriptions size="small"',`          {invoice.accountingChange ? <Alert type={invoice.accountingChange.status === "REJECTED" ? "warning" : "info"} showIcon message={invoice.accountingChange.status === "PENDING" ? "Có thay đổi chờ sale/quản lý xác nhận lại" : invoice.accountingChange.status === "CONFIRMED" ? "Thay đổi đã được xác nhận lại" : "Quản lý từ chối xác nhận thay đổi"} action={<Button size="small" onClick={() => navigate(\x60/sales/invoice-changes/\x24{invoice.id}\x60)}>Xem trước / sau</Button>} style={{ marginBottom: 12 }} /> : null}
          <Descriptions size="small"`));
edit('features/sales/ui/issue-invoice-modal.css',s=>s+`
.invoice-edit-reason { display: grid; gap: 4px; margin-top: 12px; }
.invoice-edit-mobile-line { padding: 10px 0; border-bottom: 1px solid #edf0f4; }
.invoice-edit-mobile-line > strong, .invoice-edit-mobile-line > small { display: block; overflow-wrap: anywhere; }
.invoice-edit-mobile-line > small { color: #667085; }
.invoice-edit-mobile-line.is-omitted { background: #fff2f0; }
.invoice-edit-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px; margin-top: 6px; }
.invoice-edit-fields label { min-width: 0; }
.invoice-edit-fields .ant-input-number { max-width: 100%; }
.invoice-batch-line { display: grid; gap: 6px; padding: 10px 0; border-bottom: 1px solid #edf0f4; }
.invoice-batch-line > strong { overflow-wrap: anywhere; }
.invoice-batch-line > button { justify-self: start; }
@media (max-width: 767px) {
  .issue-invoice-modal { max-width: calc(100vw - 16px); margin-inline: auto; }
  .issue-invoice-modal .ant-modal-body { max-height: calc(100dvh - 180px); }
  .issue-invoice-modal .ant-modal-footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
  .issue-invoice-modal .ant-modal-footer > * { margin-inline-start: 0 !important; }
}
`);
console.log('Wired selection, batch modal, review navigation and compact mobile styles');
