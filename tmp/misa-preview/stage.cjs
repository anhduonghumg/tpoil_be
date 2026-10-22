const fs = require('fs'), path = require('path'), crypto = require('crypto');
const root = 'D:/code/tpoil/frontend', target = __dirname, manifest = [];
function stage(file, transform) {
  const dest = path.join(root, file), old = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
  const next = transform(old?.toString('utf8') ?? '');
  const staged = path.join(target, file); fs.mkdirSync(path.dirname(staged), {recursive:true}); fs.writeFileSync(staged, next);
  manifest.push({file, hash:old ? crypto.createHash('sha256').update(old).digest('hex') : null});
}
function replace(s, a, b) {if(!s.includes(a)) throw Error('Missing '+a); return s.replace(a,b)}
stage('src/config/routes.ts', s => replace(s, '    preview: ["POST", "/sales-invoices/preview"] as RouteTuple,', '    misaPreview: ["POST", "/sales-invoices/misa-preview"] as RouteTuple,\n    draftMisaPreview: ["POST", "/sales-invoices/:id/misa-preview"] as RouteTuple,\n    preview: ["POST", "/sales-invoices/preview"] as RouteTuple,'));
stage('src/features/sales/api.ts', s => replace(s, '  preview: (source: InvoiceSource) =>', `  misaPreview: (source: InvoiceSource) =>
    apiCall<ApiResponse<{ url: string; expiresInSeconds: number }>>("salesInvoices.misaPreview", { data: source }).then(unwrap<{ url: string; expiresInSeconds: number }>),

  draftMisaPreview: (id: string) =>
    apiCall<ApiResponse<{ url: string; expiresInSeconds: number }>>("salesInvoices.draftMisaPreview", { params: { id } }).then(unwrap<{ url: string; expiresInSeconds: number }>),

  preview: (source: InvoiceSource) =>`));
stage('src/features/sales/ui/IssueInvoiceModal.tsx', s => {
 s=replace(s,'import React from "react";', 'import React, { useRef, useState } from "react";');
 s=replace(s,'{ Alert, Modal, Table, Tag, Tooltip, Typography }','{ Alert, Button, Modal, Table, Tag, Tooltip, Typography }');
 s=replace(s,'import "./issue-invoice-modal.css";', 'import { extractApiError } from "../../../shared/lib/httpError";\nimport "./issue-invoice-modal.css";');
 s=replace(s,'  cancelText,\n','  cancelText,\n  loadMisaPreview,\n');
 s=replace(s,'  cancelText?: string;', '  cancelText?: string;\n  loadMisaPreview?: () => Promise<{ url: string; expiresInSeconds: number }>;');
 s=replace(s,'  const settingsQuery = useMisaSettings();', `  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const previewBusy = useRef(false);
  async function openMisaPreview() {
    if (!loadMisaPreview || previewBusy.current) return;
    // Open synchronously from the user gesture so Safari permits the new tab.
    const viewer = window.open("about:blank", "_blank");
    if (!viewer) { setPreviewError("Trình duyệt đang chặn cửa sổ xem trước. Cho phép mở cửa sổ rồi thử lại."); return; }
    viewer.opener = null;
    viewer.document.title = "Đang tải bản xem trước MISA";
    viewer.document.body.textContent = "Đang lấy bản PDF từ MISA…";
    previewBusy.current = true; setPreviewLoading(true); setPreviewError("");
    try {
      const result = await loadMisaPreview();
      if (!viewer.closed) viewer.location.replace(result.url);
    } catch (err) { viewer.close(); setPreviewError(extractApiError(err).message); }
    finally { previewBusy.current = false; setPreviewLoading(false); }
  }
  const settingsQuery = useMisaSettings();`);
 s=replace(s,'      okButtonProps={{ size: "small" }}', '      footer={(_, { OkBtn, CancelBtn }) => <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>{loadMisaPreview ? <Button size="small" loading={previewLoading} disabled={loading} onClick={() => void openMisaPreview()}>Xem trước MISA</Button> : null}<CancelBtn /><OkBtn /></div>}\n      okButtonProps={{ size: "small", disabled: previewLoading }}');
 s=replace(s,'      {error ? <Alert', '      {previewError ? <Alert type="error" showIcon message={previewError} className="issue-alert" /> : null}\n      {error ? <Alert');
 return s;
});
stage('src/features/sales/ui/InvoiceIssueWorkspace.tsx', s => {
 s=replace(s, '>Xem trước hóa đơn</Button>', '>Kiểm tra và tiếp tục</Button>');
 s=replace(s,'<IssueInvoiceModal open error={error}', '<IssueInvoiceModal open loadMisaPreview={() => draftId ? SalesInvoicesApi.draftMisaPreview(draftId) : SalesInvoicesApi.misaPreview(review.source)} error={error}');
 return s;
});
stage('src/features/sales/ui/SalesInvoiceDrawer.tsx', s => replace('import { SalesInvoicesApi } from "../api";\n'+s,'        open={Boolean(confirmIssue)}', '        loadMisaPreview={invoice ? () => SalesInvoicesApi.draftMisaPreview(invoice.id) : undefined}\n        open={Boolean(confirmIssue)}'));
fs.writeFileSync(path.join(target,'manifest.json'), JSON.stringify(manifest,null,2));
console.log('Staged '+manifest.length+' files');
