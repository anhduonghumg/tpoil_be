import React, { useState } from "react";
import { Alert, Button, Empty, Grid, Pagination, Select, Skeleton, Space, Table, Tabs, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import dayjs from "dayjs";
import { Link } from "react-router-dom";
import { PartySelect } from "../../../shared/ui/PartySelect";
import { FilterButton, FilterTags, RefreshButton } from "../../../shared/ui/TableFilter";
import type { ActiveFilterTag } from "../../../shared/ui/TableFilter";
import { useProductSelect } from "../../products/hooks";
import { useCustomerStock } from "../hooks";
import type { CustomerStockDetailRow, CustomerStockSummaryRow } from "../types";
import { formatQty } from "../ui/labels";
import "../../../shared/ui/page-shell.css";
import "../../../shared/ui/data-grid.css";
import "../customer-stock.css";

type StockTab = "summary" | "details";
const PAGE_SIZE = 20;

function Quantity({ value, unit, strong = false }: { value: string; unit: string; strong?: boolean }) {
  return (
    <span className={`data-grid-num${strong ? " data-grid-strong" : ""}`}>
      {formatQty(value)} <span className="customer-stock-unit">{unit}</span>
    </span>
  );
}

function Identity({ name, code }: { name: string; code?: string | null }) {
  return (
    <div className="customer-stock-identity">
      <span className="data-grid-strong">{name}</span>
      {code ? <span className="data-grid-sub">{code}</span> : null}
    </div>
  );
}

function StockCard({ row }: { row: CustomerStockSummaryRow | CustomerStockDetailRow }) {
  const detail = "salesOrderLineId" in row ? row : null;
  return (
    <article className="customer-stock-card">
      <div className="customer-stock-card-heading">
        <Identity name={row.customer.name} code={row.customer.code} />
        {detail ? <Link to={`/sales/orders/${detail.salesOrderId}`}>{detail.orderNo}</Link> : null}
      </div>
      <Identity name={row.product.name} code={row.product.code} />
      {detail ? (
        <p className="customer-stock-card-meta">
          {dayjs(detail.orderDate).format("DD/MM/YYYY")} · Kho: {detail.warehouse?.name ?? "Chưa xác định"}
        </p>
      ) : null}
      <div className="customer-stock-remaining">
        <span>Còn có thể rút</span>
        <Quantity value={row.remainingQty} unit={row.product.uom} strong />
      </div>
      <dl className="customer-stock-card-quantities">
        <div><dt>Tổng đặt</dt><dd><Quantity value={row.totalQty} unit={row.product.uom} /></dd></div>
        <div><dt>Đã rút</dt><dd><Quantity value={row.issuedQty} unit={row.product.uom} /></dd></div>
        <div><dt>Đang giữ cho phiếu rút</dt><dd><Quantity value={row.heldQty} unit={row.product.uom} /></dd></div>
        {detail ? (
          <div><dt>Điều chỉnh</dt><dd><Quantity value={detail.adjustedQty} unit={detail.product.uom} /></dd></div>
        ) : (
          <div><dt>Số đơn lô</dt><dd>{"lotOrders" in row ? formatQty(row.lotOrders) : "—"}</dd></div>
        )}
      </dl>
    </article>
  );
}

/** Commercial balances from active lot orders; quantities are supplied by the sales API. */
export default function CustomerStockPage() {
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.md;
  const [tab, setTab] = useState<StockTab>("summary");
  const [pages, setPages] = useState({ summary: 1, details: 1 });
  const [customerPartyId, setCustomerPartyId] = useState<string>();
  const [productId, setProductId] = useState<string>();
  const [productLabel, setProductLabel] = useState<string>();
  const [productKeyword, setProductKeyword] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const productsQuery = useProductSelect(productKeyword);
  const query = useCustomerStock({ customerPartyId, productId });
  const summary = query.data?.summary ?? [];
  const details = query.data?.details ?? [];
  const filterCount = Number(Boolean(customerPartyId)) + Number(Boolean(productId));
  const total = tab === "summary" ? summary.length : details.length;
  const page = Math.min(pages[tab], Math.max(1, Math.ceil(total / PAGE_SIZE)));
  const offset = (page - 1) * PAGE_SIZE;
  const summaryPage = summary.slice(offset, offset + PAGE_SIZE);
  const detailPage = details.slice(offset, offset + PAGE_SIZE);
  const hasData = query.data != null;
  const initialLoading = !hasData && query.isPending;

  const resetPages = () => setPages({ summary: 1, details: 1 });
  const clearFilters = () => {
    setCustomerPartyId(undefined);
    setProductId(undefined);
    setProductLabel(undefined);
    setProductKeyword("");
    resetPages();
  };
  const filterTags: ActiveFilterTag[] = [];
  if (customerPartyId) {
    const customer = summary.find((row) => row.customer.id === customerPartyId)?.customer;
    filterTags.push({
      key: "customer",
      label: customer ? `Khách hàng: ${customer.name}` : "Đang lọc theo khách hàng",
      onClear: () => { setCustomerPartyId(undefined); resetPages(); },
    });
  }
  if (productId) {
    filterTags.push({
      key: "product",
      label: `Mặt hàng: ${productLabel ?? "đã chọn"}`,
      onClear: () => { setProductId(undefined); setProductLabel(undefined); setProductKeyword(""); resetPages(); },
    });
  }

  const filterPanel = (
    <div className="page-shell-filter-panel customer-stock-filter-panel">
      <div className="customer-stock-filter-field">
        <label htmlFor="customer-stock-customer">Khách hàng</label>
        <PartySelect
          id="customer-stock-customer"
          partyRole="CUSTOMER"
          allowClear
          styles={{ popup: { root: { minWidth: 0, maxWidth: "calc(100vw - 32px)" } } }}
          size={isMobile ? "middle" : "small"}
          placeholder="Mọi khách hàng"
          value={customerPartyId}
          onChange={(value) => { setCustomerPartyId(value ?? undefined); resetPages(); }}
        />
      </div>
      <div className="customer-stock-filter-field">
        <label htmlFor="customer-stock-product">Mặt hàng</label>
        <Select
          id="customer-stock-product"
          allowClear
          showSearch
          size={isMobile ? "middle" : "small"}
          filterOption={false}
          placeholder="Mọi mặt hàng"
          value={productId}
          loading={productsQuery.isFetching}
          onSearch={setProductKeyword}
          onChange={(value: string | undefined) => {
            setProductId(value);
            setProductLabel(productsQuery.data?.find((product) => product.id === value)?.name);
            setProductKeyword("");
            resetPages();
          }}
          options={(productsQuery.data ?? []).map((product) => ({ value: product.id, label: `${product.code} - ${product.name}` }))}
        />
        {productsQuery.isError ? (
          <Typography.Text type="danger" role="alert">Không tải được danh mục mặt hàng. Hãy thử lại khi mở bộ lọc.</Typography.Text>
        ) : null}
      </div>
      <Space className="customer-stock-filter-footer">
        <Button size={isMobile ? "middle" : "small"} disabled={!filterCount} onClick={clearFilters}>Xóa bộ lọc</Button>
        <Button size={isMobile ? "middle" : "small"} type="primary" onClick={() => setFilterOpen(false)}>Đóng</Button>
      </Space>
    </div>
  );

  const quantityColumn = (title: string, key: "totalQty" | "issuedQty" | "heldQty" | "remainingQty", width = 125): ColumnsType<CustomerStockSummaryRow>[number] => ({
    title, key, width, align: "right",
    render: (_, row) => <Quantity value={row[key]} unit={row.product.uom} strong={key === "remainingQty"} />,
  });
  const summaryColumns: ColumnsType<CustomerStockSummaryRow> = [
    { title: "Khách hàng", key: "customer", width: 210, render: (_, row) => <Identity name={row.customer.name} code={row.customer.code} /> },
    { title: "Mặt hàng", key: "product", width: 190, render: (_, row) => <Identity name={row.product.name} code={row.product.code} /> },
    quantityColumn("Tổng đặt", "totalQty"),
    quantityColumn("Đã rút", "issuedQty"),
    quantityColumn("Đang giữ", "heldQty"),
    quantityColumn("Còn có thể rút", "remainingQty", 150),
    { title: "Số đơn lô", dataIndex: "lotOrders", width: 95, align: "right", render: (value) => <span className="data-grid-num">{formatQty(value)}</span> },
  ];
  const detailColumns: ColumnsType<CustomerStockDetailRow> = [
    { title: "Đơn lô", key: "order", width: 150, render: (_, row) => (
      <div className="customer-stock-identity">
        <Link to={`/sales/orders/${row.salesOrderId}`}>{row.orderNo}</Link>
        <span className="data-grid-sub">{dayjs(row.orderDate).format("DD/MM/YYYY")}</span>
      </div>
    ) },
    { title: "Khách hàng", key: "customer", width: 200, render: (_, row) => <Identity name={row.customer.name} code={row.customer.code} /> },
    { title: "Mặt hàng / Kho", key: "product", width: 240, render: (_, row) => (
      <div className="customer-stock-identity">
        <span className="data-grid-strong">{row.product.name}</span>
        <span className="data-grid-sub">{row.product.code} · {row.warehouse?.name ?? "Chưa xác định kho"}</span>
      </div>
    ) },
    ...([ ["Tổng đặt", "totalQty"], ["Đã rút", "issuedQty"], ["Điều chỉnh", "adjustedQty"], ["Đang giữ", "heldQty"], ["Còn có thể rút", "remainingQty"] ] as const).map(([title, key]) => ({
      title, key, width: key === "remainingQty" ? 150 : 125, align: "right" as const,
      render: (_: unknown, row: CustomerStockDetailRow) => <Quantity value={row[key]} unit={row.product.uom} strong={key === "remainingQty"} />,
    })),
  ];
  const empty = (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={filterCount ? "Không có đơn lô phù hợp với bộ lọc." : "Chưa có tồn thương mại từ đơn lô đã duyệt."}
    >
      {filterCount ? <Button onClick={clearFilters}>Xóa bộ lọc</Button> : null}
    </Empty>
  );

  return (
    <div className="page-shell customer-stock-page">
      <Tabs
        className="page-shell-tabs"
        activeKey={tab}
        onChange={(key) => setTab(key as StockTab)}
        items={[{ key: "summary", label: "Theo khách & mặt hàng" }, { key: "details", label: "Chi tiết đơn lô" }]}
        tabBarExtraContent={{ right: (
          <Space size={6} className="customer-stock-actions">
            <FilterButton count={filterCount} open={filterOpen} onOpenChange={(open) => {
              setFilterOpen(open);
              if (open && productsQuery.isError) void productsQuery.refetch();
            }} content={filterPanel} />
            <RefreshButton loading={query.isFetching} onClick={() => { void query.refetch(); }} />
          </Space>
        ) }}
      />
      <FilterTags items={filterTags} />
      {query.isError ? (
        <Alert
          type={hasData ? "warning" : "error"}
          showIcon
          message={hasData ? "Chưa làm mới được dữ liệu" : "Không tải được tồn kho thương mại"}
          description={hasData ? "Đang hiển thị dữ liệu của lần tải thành công trước. Vui lòng thử lại." : "Vui lòng thử lại. Chưa thể xác định số lượng tồn từ lần tải này."}
          action={<Button size="small" loading={query.isFetching} onClick={() => { void query.refetch(); }}>Thử lại</Button>}
        />
      ) : null}
      {initialLoading ? (
        <div className="customer-stock-loading" role="status" aria-label="Đang tải tồn kho thương mại">
          <Skeleton active paragraph={{ rows: 5 }} />
        </div>
      ) : hasData ? (
        <div className="customer-stock-results" aria-busy={query.isFetching}>
          <div className="customer-stock-result-meta" role="status">
            <span>{formatQty(total)} {tab === "summary" ? "nhóm khách hàng / mặt hàng" : "dòng đơn lô"}</span>
            <span>{query.isFetching ? "Đang làm mới…" : `Cập nhật ${dayjs(query.dataUpdatedAt).format("HH:mm DD/MM/YYYY")}`}</span>
          </div>
          {isMobile ? (
            total ? <div className="customer-stock-cards">
              {tab === "summary"
                ? summaryPage.map((row) => <StockCard key={`${row.customer.id}-${row.product.id}`} row={row} />)
                : detailPage.map((row) => <StockCard key={row.salesOrderLineId} row={row} />)}
            </div> : empty
          ) : tab === "summary" ? (
            <Table<CustomerStockSummaryRow>
              className="data-grid customer-stock-grid" size="small" bordered tableLayout="fixed"
              rowKey={(row) => `${row.customer.id}-${row.product.id}`} columns={summaryColumns}
              dataSource={summaryPage} scroll={{ x: 1020 }} pagination={false} locale={{ emptyText: empty }}
            />
          ) : (
            <Table<CustomerStockDetailRow>
              className="data-grid customer-stock-grid" size="small" bordered tableLayout="fixed"
              rowKey="salesOrderLineId" columns={detailColumns}
              dataSource={detailPage} scroll={{ x: 1365 }} pagination={false} locale={{ emptyText: empty }}
            />
          )}
          {total > PAGE_SIZE ? <Pagination
            className="customer-stock-pagination" current={page} pageSize={PAGE_SIZE} total={total}
            size={isMobile ? "default" : "small"} simple={isMobile} showSizeChanger={false}
            onChange={(nextPage) => setPages((previous) => ({ ...previous, [tab]: nextPage }))}
          /> : null}
        </div>
      ) : null}
    </div>
  );
}
