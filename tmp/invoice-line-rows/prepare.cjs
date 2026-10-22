const fs = require('fs'), path = require('path');
const root = 'D:/code/tpoil/frontend/src/features/sales';
const stage = __dirname;
let page = fs.readFileSync(root + '/page/SalesInvoicesPage.tsx', 'utf8');
function replace(old, next) { if (!page.includes(old)) throw Error('Missing: '+old); page = page.replace(old, next); }
replace('type InvoiceTab =', `// Every cell uses the same line order and height, keeping product/quantity/price aligned.
function lineCells<T>(lines: T[], render: (line: T) => React.ReactNode) {
  return <div className="invoice-line-cells">{lines.map((line, index) => <div className="invoice-line-cell" key={index}>{render(line)}</div>)}</div>;
}

function invoiceDiscountUnitPrice(line: SalesInvoiceLine) {
  const qty = Number(line.qty);
  return qty !== 0 ? Number(line.discountAmount ?? 0) / qty : Number(line.discountAmount ?? 0) === 0 ? 0 : null;
}

function renderDiscount(value: string | number | null) {
  return value == null ? <Tooltip title="Không thể quy đổi CK/đv khi số lượng bằng 0">—</Tooltip> : formatMoney(value);
}

type InvoiceTab =`);
const start = page.indexOf('    { title: "Loại hàng",', page.indexOf('const invoiceColumns'));
const end = page.indexOf('    { title: "Tổng thanh toán",', start);
page = page.slice(0,start) + `    { title: "Loại hàng", key: "products", width: 110, render: (_, row) => lineCells(row.lines ?? [], line => <span className="invoice-product-code" title={line.product?.code ?? line.description}>{line.product?.code ?? line.description ?? "—"}</span>) },
    { title: "Số lượng", key: "qty", width: 92, align: "right", render: (_, row) => lineCells(row.lines ?? [], line => formatQty(line.qty)) },
    { title: <Tooltip title="Chiết khấu trên mỗi đơn vị; đã trừ trong đơn giá HĐ">CK/đv</Tooltip>, key: "discount", width: 92, align: "right", render: (_, row) => lineCells(row.lines ?? [], line => renderDiscount(invoiceDiscountUnitPrice(line))) },
    { title: "Đơn giá HĐ (sau CK)", key: "unitPrice", width: 124, align: "right", render: (_, row) => lineCells(row.lines ?? [], line => renderInvoiceUnitPrices([line])) },
    { title: "Thuế", key: "tax", width: 72, align: "right", render: (_, row) => lineCells(row.lines ?? [], line => renderTaxRates([line])) },
` + page.slice(end);
const sourceStart = page.indexOf('    { title: "Loại hàng",', page.indexOf('const unissuedColumns'));
const sourceEnd = page.indexOf('    { title: "Tổng thanh toán",', sourceStart);
page = page.slice(0,sourceStart) + `    { title: "Loại hàng", key: "products", width: 110, render: (_, row) => row.estimatedLines?.length ? lineCells(row.estimatedLines, line => <span className="invoice-product-code" title={line.productCode ?? ""}>{line.productCode ?? "—"}</span>) : row.itemCodes.join(", ") || "—" },
    { title: "Số lượng", key: "qty", width: 92, align: "right", render: (_, row) => row.estimatedLines?.length ? lineCells(row.estimatedLines, line => formatQty(line.qty)) : formatQty(row.estimatedQty) },
    { title: <Tooltip title="Chiết khấu trên mỗi đơn vị; đã trừ trong đơn giá HĐ">CK/đv</Tooltip>, key: "discount", width: 92, align: "right", render: (_, row) => row.estimatedLines?.length ? lineCells(row.estimatedLines, line => renderDiscount(line.discountUnitPrice)) : "—" },
    { title: "Đơn giá HĐ (sau CK)", key: "estimatedUnitPrice", width: 124, align: "right", render: (_, row) => row.estimatedLines?.length ? lineCells(row.estimatedLines, line => <Tooltip title={\`Đã trừ CK, chưa VAT. Sau VAT: \${formatMoney(line.paymentUnitPrice)}\`}>{formatMoney(line.netUnitPrice)}</Tooltip>) : renderEstimatedUnitPrices(row) },
    { title: "Thuế", key: "estimatedTax", width: 72, align: "right", render: (_, row) => row.estimatedLines?.length ? lineCells(row.estimatedLines, line => line.taxRateName) : renderEstimatedTaxRates(row) },
` + page.slice(sourceEnd);
const warningStart = page.indexOf('    {\n      title: "Công nợ",',page.indexOf('const unissuedColumns'));
const warningEnd = page.indexOf('    { title: "Trạng thái HĐ",',warningStart);
if(warningStart < 0 || warningEnd < 0) throw Error('Missing warnings');
page = page.slice(0,warningStart) + page.slice(warningEnd);
replace('      <MobileListValues items={[{ label: "Số lượng",', `      {(source?.estimatedLines?.length || lines.length) ? <div className="invoice-mobile-lines">
        {source ? source.estimatedLines?.map((line, index) => <div className="invoice-mobile-line" key={index}>
          <strong>{line.productCode ?? "—"}</strong><span>{formatQty(line.qty)} × {formatMoney(line.netUnitPrice)}</span>
          <small>CK/đv: {formatMoney(line.discountUnitPrice)} · Thuế: {line.taxRateName}</small>
        </div>) : lines.map((line, index) => <div className="invoice-mobile-line" key={index}>
          <strong>{line.product?.code ?? line.description}</strong><span>{formatQty(line.qty)} × {formatMoney(invoiceNetUnitPrice(line))}</span>
          <small>CK/đv: {renderDiscount(invoiceDiscountUnitPrice(line))} · Thuế: {renderTaxRates([line])}</small>
        </div>)}
      </div> : null}
      <MobileListValues items={[{ label: "Số lượng",`);
let types = fs.readFileSync(root+'/types.ts','utf8');
types = types.replace('export type UnissuedInvoiceSource = {', `export type UnissuedInvoiceLine = {
  productCode: string | null;
  qty: string;
  /** Source order discount is per unit, unlike SalesInvoiceLine.discountAmount. */
  discountUnitPrice: string;
  netUnitPrice: string;
  paymentUnitPrice: string;
  taxRateName: string;
  lineTotal: string;
};

export type UnissuedInvoiceSource = {`);
types = types.replace('  estimatedGrandTotal: string;', '  estimatedGrandTotal: string;\n  estimatedLines?: UnissuedInvoiceLine[];');
let css = fs.readFileSync(root+'/sales-invoices.css','utf8');
css += `
.invoice-line-cells { min-width: 0; }
.invoice-line-cell { height: 28px; line-height: 28px; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.invoice-line-cell + .invoice-line-cell { border-top: 1px solid #edf0f4; }
.invoice-product-code { display: block; overflow: hidden; text-overflow: ellipsis; }
.invoice-mobile-lines { margin-block: 6px; min-width: 0; }
.invoice-mobile-line { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 8px; padding-block: 6px; font-variant-numeric: tabular-nums; }
.invoice-mobile-line + .invoice-mobile-line { border-top: 1px solid #edf0f4; }
.invoice-mobile-line strong { overflow-wrap: anywhere; }
.invoice-mobile-line span { text-align: right; }
.invoice-mobile-line small { grid-column: 1 / -1; color: #667085; }
`;
fs.writeFileSync(stage+'/SalesInvoicesPage.tsx',page);
fs.writeFileSync(stage+'/types.ts',types);
fs.writeFileSync(stage+'/sales-invoices.css',css);
console.log('Prepared invoice line layout, types and CSS');
