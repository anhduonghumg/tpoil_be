BEGIN;
-- Hóa đơn đầu ra lấy từ CQT qua MISA meInvoice Bot: dùng chung kết nối và lượt đồng bộ với đầu vào.
ALTER TABLE "public"."InputInvoiceConnection" ADD COLUMN "lastOutSync" TIMESTAMP(3);
ALTER TABLE "public"."InputInvoiceRun" ADD COLUMN "direction" TEXT NOT NULL DEFAULT 'IN';
ALTER TABLE "public"."InputInvoiceRun" ADD CONSTRAINT "InputInvoiceRun_direction" CHECK ("direction" IN ('IN','OUT'));
-- Mỗi chiều một lượt đang chạy; hai chiều vẫn xếp hàng nhau trong worker theo khóa kết nối.
DROP INDEX "InputInvoiceRun_one_active";
CREATE UNIQUE INDEX "InputInvoiceRun_one_active" ON "InputInvoiceRun" ("connectionId","direction") WHERE "state" IN ('QUEUED','RUNNING');

CREATE TABLE "public"."OutputInvoice" (
    "id" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "externalId" TEXT NOT NULL,
    "transId" TEXT,
    "invoiceNo" TEXT NOT NULL,
    "series" TEXT NOT NULL,
    "template" TEXT NOT NULL,
    "issued" DATE NOT NULL,
    "buyer" TEXT NOT NULL,
    "buyerTax" TEXT NOT NULL,
    "sellerTax" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "net" DECIMAL(28,6) NOT NULL,
    "vat" DECIMAL(28,6) NOT NULL,
    "total" DECIMAL(28,6) NOT NULL,
    "status" TEXT NOT NULL,
    "sourceStatus" INTEGER,
    "processing" INTEGER,
    "cqtCode" TEXT,
    "hasXml" BOOLEAN NOT NULL,
    "hasPdf" BOOLEAN NOT NULL,
    "search" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "salesInvoiceId" UUID,
    "match" TEXT NOT NULL DEFAULT 'ONLY_CQT',
    "discrepancies" JSONB NOT NULL DEFAULT '[]',
    "matchedAt" TIMESTAMP(3),
    "hash" TEXT NOT NULL DEFAULT '',
    "attention" BOOLEAN NOT NULL DEFAULT true,
    "reviewNote" TEXT,
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OutputInvoice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OutputInvoice_salesInvoiceId_key" ON "public"."OutputInvoice"("salesInvoiceId");
CREATE INDEX "OutputInvoice_connectionId_issued_idx" ON "public"."OutputInvoice"("connectionId", "issued");
CREATE INDEX "OutputInvoice_connectionId_attention_idx" ON "public"."OutputInvoice"("connectionId", "attention");
CREATE UNIQUE INDEX "OutputInvoice_connectionId_externalId_key" ON "public"."OutputInvoice"("connectionId", "externalId");
ALTER TABLE "public"."OutputInvoice" ADD CONSTRAINT "OutputInvoice_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "public"."InputInvoiceConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "public"."OutputInvoice" ADD CONSTRAINT "OutputInvoice_salesInvoiceId_fkey" FOREIGN KEY ("salesInvoiceId") REFERENCES "public"."SalesInvoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "public"."OutputInvoice" ADD CONSTRAINT "OutputInvoice_match" CHECK ("match" IN ('MATCHED','MISMATCH','ONLY_CQT'));
COMMIT;
