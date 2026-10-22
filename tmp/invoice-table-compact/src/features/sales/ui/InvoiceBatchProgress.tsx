import React, { useEffect } from "react";
import { Alert, Button, Modal, Progress, Space, Tag } from "antd";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import dayjs from "dayjs";
import { SalesInvoicesApi } from "../api";
import type { InvoiceBatchItemState, InvoiceBatchRun } from "../types";
import { CommonTable } from "../../../shared/ui/CommonTable";
import { MobileList, MobileListItem } from "../../../shared/ui/MobileList";
import { useIsMobile } from "../../../shared/ui/mobile";
import { useCan } from "../../../shared/authz/useCan";
import { extractApiError } from "../../../shared/lib/httpError";

const active = (run?: InvoiceBatchRun) => !!run && ["PENDING", "PROCESSING"].includes(run.status);
function label(run: InvoiceBatchRun) {
  if (active(run)) return run.stopRequested ? "Đang dừng sau hóa đơn hiện tại" : run.status === "PENDING" ? "Chờ worker" : "Đang phát hành";
  return run.stopRequested ? "Đã dừng" : run.counts.failed ? "Hoàn tất, có lỗi" : "Hoàn tất";
}
const itemLabels = { PENDING: "Chờ xử lý", RUNNING: "Đang phát hành", DONE: "Thành công", FAILED: "Lỗi", CANCELLED: "Chưa xuất · đã dừng" };

export function InvoiceBatchProgressModal({ id, onClose }: { id: string; onClose: () => void }) {
  const mobile = useIsMobile(), client = useQueryClient(), { can } = useCan();
  const query = useQuery({ queryKey: ["salesInvoices", "batch", id], queryFn: () => SalesInvoicesApi.batch(id), refetchInterval: q => !q.state.data || active(q.state.data) ? 2500 : false });
  const run = query.data;
  const action = useMutation({ mutationFn: (kind: "stop" | "retry") => kind === "stop" ? SalesInvoicesApi.stopBatch(id) : SalesInvoicesApi.retryBatch(id),
    onSuccess: data => { client.setQueryData(["salesInvoices", "batch", id], data); void client.invalidateQueries({ queryKey: ["salesInvoices", "batches"] }); void client.invalidateQueries({ queryKey: ["salesInvoices", "list"] }); },
  });
  const confirmStop = () => Modal.confirm({ title: "Dừng phần chưa phát hành?", content: "Hóa đơn đang gửi sẽ được xử lý xong. Các hóa đơn thành công được giữ nguyên.", okText: "Dừng phần còn lại", cancelText: "Tiếp tục chạy", okButtonProps: { size: "small" }, cancelButtonProps: { size: "small" }, onOk: () => action.mutateAsync("stop") });
  const status = (item: InvoiceBatchItemState) => <Tag color={item.status === "DONE" ? "success" : item.status === "FAILED" ? "error" : "default"}>{itemLabels[item.status]}</Tag>;
  return <Modal open width={900} title={run ? `${label(run)} · ${run.counts.done}/${run.counts.total}` : "Tiến độ đợt xuất"} className="issue-invoice-modal" onCancel={onClose} footer={<Space wrap>
    <Button size="small" loading={query.isFetching} onClick={() => void query.refetch()}>Làm mới</Button>
    {run && can("sales.invoice.issue") ? active(run) ? <Button size="small" danger disabled={run.stopRequested || action.isPending} onClick={confirmStop}>Dừng phần chưa xuất</Button> : run.counts.failed + run.counts.cancelled + run.counts.running + run.counts.pending > 0 ? <Button size="small" type="primary" loading={action.isPending} onClick={() => action.mutate("retry")}>Tiếp tục / thử lại phần chưa thành công</Button> : null : null}
    <Button size="small" onClick={onClose}>{active(run) ? "Đóng · vẫn chạy nền" : "Đóng"}</Button>
  </Space>}>
    <Alert type="info" showIcon message="Tiến độ được lưu trên máy chủ. Có thể đóng trang và mở lại từ Đợt xuất gần đây." />
    {query.isError || action.isError ? <Alert type="error" message={extractApiError(query.error ?? action.error).message} /> : null}
    {run ? <>
      <small>Mã đợt: {run.id} · {dayjs(run.queuedAt).format("DD/MM/YYYY HH:mm")}</small>
      <Progress percent={Math.round((run.counts.done + run.counts.failed + run.counts.cancelled) / Math.max(1, run.counts.total) * 100)} size="small" status={run.counts.failed ? "exception" : undefined} />
      <Space wrap><Tag color="success">Thành công {run.counts.done}</Tag><Tag color="error">Lỗi {run.counts.failed}</Tag><Tag>Chờ {run.counts.pending}</Tag><Tag>Đang xử lý {run.counts.running}</Tag><Tag>Đã dừng {run.counts.cancelled}</Tag></Space>
      {run.error ? <Alert type="warning" message={run.error} /> : null}
      {mobile ? <MobileList>{(run.items ?? []).map(item => <MobileListItem key={item.index} title={item.sourceNo} status={status(item)} description={<><span>{item.customerCode}</span><span>{item.invoiceNo}</span></>}><span style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{item.error}</span></MobileListItem>)}</MobileList> : <CommonTable<InvoiceBatchItemState> tableKey="sales-invoices:batch-progress" rowKey="index" size="small" pagination={{ pageSize: 20, showSizeChanger: false }} dataSource={run.items ?? []} columns={[
        { key: "source", title: "Đơn/phiếu", dataIndex: "sourceNo", width: 150 }, { key: "customer", title: "Khách hàng", dataIndex: "customerCode", width: 110 },
        { key: "status", title: "Trạng thái", width: 130, render: (_, item) => status(item) }, { key: "invoice", title: "Số hóa đơn", dataIndex: "invoiceNo", width: 130 },
        { key: "error", title: "Chi tiết lỗi", dataIndex: "error", width: 260, render: text => <span title={text} style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{text}</span> },
      ]} />}
    </> : null}
  </Modal>;
}

export function InvoiceBatchHistory({ onOpen }: { onOpen: (id: string) => void }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["salesInvoices", "batches"], queryFn: SalesInvoicesApi.batches, refetchInterval: 10_000 });
  const terminal = query.data?.filter(run => !active(run)).map(run => `${run.id}:${run.generation}:${run.status}`).join("|") ?? "";
  useEffect(() => {
    if (!terminal) return;
    void client.invalidateQueries({ queryKey: ["salesInvoices", "list"] });
    void client.invalidateQueries({ queryKey: ["salesInvoices", "unissued"] });
  }, [terminal, client]);
  return <details className="invoice-batch-history">
    <summary>{query.data?.some(active) ? <><span>Lịch sử xuất hàng loạt</span><Tag color="processing">Đang chạy</Tag></> : "Lịch sử xuất hàng loạt"}</summary>
    <div className="invoice-batch-history-content">{query.isError ? <Alert type="warning" message="Chưa tải được lịch sử đợt xuất" action={<Button size="small" onClick={() => void query.refetch()}>Tải lại</Button>} /> : !query.data?.length ? <div className="invoice-batch-history-empty"><strong>Chưa có đợt xuất nào</strong><span>Các đợt xuất hàng loạt sẽ hiện ở đây để bạn theo dõi.</span></div> : <MobileList>{query.data.map(run => <MobileListItem key={run.id} title={dayjs(run.queuedAt).format("DD/MM/YYYY HH:mm")} status={<Tag>{label(run)}</Tag>} description={`${run.counts.done}/${run.counts.total} thành công · ${run.counts.failed} lỗi`}><Button size="small" onClick={() => onOpen(run.id)}>Mở tiến độ</Button></MobileListItem>)}</MobileList>}</div>
  </details>;
}
