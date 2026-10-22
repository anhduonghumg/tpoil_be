-- Hóa đơn điều chỉnh sinh từ phiếu điều chỉnh đơn bán (DCBH).
-- Số tiền trên hóa đơn vẫn luôn dương (SalesInvoice_amount_check); chiều tăng/giảm nằm ở
-- adjustmentDirection để công nợ biết cộng hay trừ.

CREATE TYPE "SalesInvoiceAdjustmentDirection" AS ENUM ('INCREASE', 'DECREASE');

ALTER TABLE "SalesInvoice"
  ADD COLUMN "salesOrderAdjustmentId" UUID,
  ADD COLUMN "adjustmentDirection" "SalesInvoiceAdjustmentDirection";

ALTER TABLE "SalesInvoice"
  ADD CONSTRAINT "SalesInvoice_salesOrderAdjustmentId_fkey"
    FOREIGN KEY ("salesOrderAdjustmentId") REFERENCES "SalesOrderAdjustment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  -- Chỉ hóa đơn điều chỉnh mới có chiều, và hóa đơn điều chỉnh bắt buộc có chiều.
  ADD CONSTRAINT "SalesInvoice_adjustment_direction_check" CHECK (
    ("documentType" = 'ADJUSTMENT') = ("adjustmentDirection" IS NOT NULL)
  ),
  ADD CONSTRAINT "SalesInvoice_adjustment_source_check" CHECK (
    "salesOrderAdjustmentId" IS NULL OR "documentType" = 'ADJUSTMENT'
  );

CREATE INDEX "SalesInvoice_salesOrderAdjustmentId_idx" ON "SalesInvoice"("salesOrderAdjustmentId");

-- Mỗi phiếu điều chỉnh có tối đa một hóa đơn tăng và một hóa đơn giảm còn hiệu lực
-- (phiếu vừa tăng giá dòng này vừa giảm lượng dòng kia sinh ra cả hai).
CREATE UNIQUE INDEX "uq_sales_invoice_adjustment_source"
  ON "SalesInvoice"("salesOrderAdjustmentId", "adjustmentDirection")
  WHERE "salesOrderAdjustmentId" IS NOT NULL AND "status" <> 'CANCELLED';

ALTER TABLE "SalesInvoiceLine" ADD COLUMN "adjustsQty" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "SalesOrderAdjustment" ADD COLUMN "invoiceCorrectedAt" TIMESTAMPTZ(6);
