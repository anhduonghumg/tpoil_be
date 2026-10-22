import React, { useEffect, useRef, useState } from "react";
import { Alert, Button, Checkbox, Modal, Progress, Space, Tag } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import { invoiceRequestId } from "../invoice-request-id";
import { SalesInvoicesApi } from "../api";
import type { UnissuedInvoiceSource } from "../types";
import { InvoiceIssueWorkspace } from "./InvoiceIssueWorkspace";
import type { PreparedInvoice } from "./InvoiceIssueWorkspace";
import { extractApiError } from "../../../shared/lib/httpError";
import { formatMoney } from "./labels";

type Item = { row: UnissuedInvoiceSource; prepared?: PreparedInvoice; invoiceId?: string; status: "CHECKING" | "READY" | "RUNNING" | "DONE" | "ERROR"; message?: string };
export function BulkInvoiceIssueModal({ rows, onClose }: { rows: UnissuedInvoiceSource[]; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [items, setItems] = useState<Item[]>(() => rows.map(row => ({ row, status: "CHECKING" })));
  const [editing, setEditing] = useState<string>();
  const [running, setRunning] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(true);
  const update = (id: string, patch: Partial<Item>) => setItems(previous => previous.map(item => item.row.id === id ? { ...item, ...patch } : item));
  useEffect(() => {
    mounted.current = true;
    let active = true;
    // Read-only preview: opening/closing the batch creates no drafts.
    void Promise.all(rows.map(async row => {
      try {
        const preview = await SalesInvoicesApi.preview(row.source);
        if (active) update(row.id, { prepared: { preview, source: { ...row.source, expectedFingerprint: preview.sourceFingerprint, requestId: invoiceRequestId() } }, status: "READY" });
      } catch (err) { if (active) update(row.id, { status: "ERROR", message: extractApiError(err).message }); }
    }));
    return () => { active = false; mounted.current = false; };
  }, [rows]);
  const processable = items.filter(item => item.status !== "DONE" && item.prepared);
  const pendingPurchase = processable.some(item => item.prepared?.preview.warnings?.some(w => w.code === "PURCHASE_INVOICE_PENDING"));
  async function run() {
    if (lock.current || !confirmed) return;
    lock.current = true; setRunning(true);
    try {
      for (const item of processable) {
        if (!mounted.current) break;
        update(item.row.id, { status: "RUNNING", message: undefined });
        let invoiceId = item.invoiceId;
        try {
          if (!invoiceId) {
            const draft = await SalesInvoicesApi.createDraft(item.prepared!.source);
            invoiceId = draft.id;
            update(item.row.id, { invoiceId });
          }
          await SalesInvoicesApi.issue(invoiceId, { overrideMissingPurchaseInvoice: item.prepared!.preview.warnings?.some(w => w.code === "PURCHASE_INVOICE_PENDING") || undefined });
          update(item.row.id, { status: "DONE" });
        } catch (err) { update(item.row.id, { status: "ERROR", message: extractApiError(err).message }); }
      }
    } finally {
      lock.current = false; setRunning(false); setConfirmed(false);
      void queryClient.invalidateQueries({ queryKey: ["salesInvoices"] });
      void queryClient.invalidateQueries({ queryKey: ["notifications"] });
    }
  }
  const edit = items.find(item => item.row.id === editing);
  const labels = { CHECKING: "Đang kiểm tra", READY: "Sẵn sàng", RUNNING: "Đang phát hành", DONE: "Thành công", ERROR: "Cần kiểm tra" };
  return <>
    <Modal open width={780} title={`Phát hành hàng loạt · ${items.length} chứng từ`} className="issue-invoice-modal" closable={!running} maskClosable={!running} onCancel={() => { if (!running) onClose(); }} footer={<Space><Button size="small" disabled={running} onClick={onClose}>Đóng</Button><Button size="small" type="primary" loading={running} disabled={!confirmed || !processable.length || items.some(item => item.status === "CHECKING")} onClick={() => void run()}>Phát hành {processable.length} hóa đơn</Button></Space>}>
      <Alert type="info" showIcon message="Kiểm tra bản xem trước từng chứng từ. Hóa đơn thành công được giữ nguyên; thử lại chỉ xử lý những chứng từ chưa thành công." />
      <Progress percent={Math.round(items.filter(item => item.status === "DONE").length / Math.max(items.length, 1) * 100)} size="small" />
      <div className="invoice-batch-list">{items.map(item => <div className="invoice-batch-line" key={item.row.id}>
        <strong>{item.row.sourceNo} · {item.row.customer.code}</strong>
        <Space wrap><Tag color={item.status === "DONE" ? "success" : item.status === "ERROR" ? "error" : "default"}>{labels[item.status]}</Tag>{item.prepared ? <span>{formatMoney(item.prepared.preview.totals.grandTotal)} đ</span> : null}</Space>
        {item.message ? <Alert type="error" message={item.message} /> : null}
        <Button size="small" disabled={running || !!item.invoiceId || item.status === "DONE" || item.status === "CHECKING"} onClick={() => setEditing(item.row.id)}>Xem trước / sửa</Button>
      </div>)}</div>
      {pendingPurchase ? <Alert type="warning" showIcon message="Đợt xuất có đơn chưa có hóa đơn đầu vào; xác nhận dưới đây đồng thời xác nhận tiếp tục với giá vốn tạm tính." /> : null}
      <Checkbox disabled={running} checked={confirmed} onChange={event => setConfirmed(event.target.checked)}>Tôi đã kiểm tra nội dung và xác nhận phát hành các hóa đơn trong đợt này.</Checkbox>
    </Modal>
    {edit ? <InvoiceIssueWorkspace key={edit.row.id} row={edit.row} initial={edit.prepared} onClose={() => setEditing(undefined)} onPrepared={prepared => { update(edit.row.id, { prepared, status: "READY", message: undefined }); setConfirmed(false); }} /> : null}
  </>;
}
