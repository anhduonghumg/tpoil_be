BEGIN;
-- Đối chiếu hóa đơn đầu ra qua meInvoice Phát hành: tải XML theo TransactionID của hóa đơn hệ thống,
-- không cần kết nối Bot. Dòng ISSUER luôn gắn đúng một hóa đơn hệ thống và không có kết nối.
ALTER TABLE "public"."OutputInvoice" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'BOT';
ALTER TABLE "public"."OutputInvoice" ALTER COLUMN "connectionId" DROP NOT NULL;
ALTER TABLE "public"."OutputInvoice" ADD CONSTRAINT "OutputInvoice_source" CHECK (
  ("source" = 'BOT' AND "connectionId" IS NOT NULL) OR
  ("source" = 'ISSUER' AND "connectionId" IS NULL AND "salesInvoiceId" IS NOT NULL)
);
CREATE UNIQUE INDEX "OutputInvoice_issuer_externalId" ON "public"."OutputInvoice" ("externalId") WHERE "source" = 'ISSUER';
CREATE INDEX "OutputInvoice_source_attention_idx" ON "public"."OutputInvoice" ("source", "attention");
COMMIT;
