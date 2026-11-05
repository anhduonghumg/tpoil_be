-- Hóa đơn thay thế và hóa đơn điều chỉnh lập từ màn hóa đơn.

ALTER TYPE "SalesInvoiceStatus" ADD VALUE IF NOT EXISTS 'REPLACED';

ALTER TABLE "SalesInvoice"
  ADD COLUMN "replacedAt" TIMESTAMPTZ(6),
  ADD COLUMN "correctionReason" TEXT,
  ADD COLUMN "agreementNo" TEXT,
  ADD COLUMN "agreementDate" DATE;

-- Phiếu điều chỉnh đơn giờ sinh được cả hóa đơn thay thế, không chỉ hóa đơn điều chỉnh.
ALTER TABLE "SalesInvoice" DROP CONSTRAINT "SalesInvoice_adjustment_source_check";
ALTER TABLE "SalesInvoice"
  ADD CONSTRAINT "SalesInvoice_adjustment_source_check" CHECK (
    "salesOrderAdjustmentId" IS NULL OR "documentType" <> 'ORIGINAL'
  );

-- Mỗi hóa đơn chỉ có tối đa một hóa đơn thay thế còn sống (nháp, đang phát hành hoặc đã phát hành).
CREATE UNIQUE INDEX "uq_sales_invoice_live_replacement"
  ON "SalesInvoice"("originalInvoiceId")
  WHERE "documentType" = 'REPLACEMENT' AND "status" <> 'CANCELLED';

ALTER TABLE "SalesOrderAdjustment" ADD COLUMN "invoiceCorrection" JSONB;
