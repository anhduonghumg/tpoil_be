-- Ngày của chứng từ ký số (ngày đơn, cuối kỳ bảng kê, ngày hóa đơn): lọc theo kỳ chứng từ ở màn Ký số.
ALTER TABLE "SigningDocument" ADD COLUMN "documentDate" DATE;
DROP INDEX IF EXISTS "SigningDocument_customerPartyId_idx";
CREATE INDEX "SigningDocument_customerPartyId_documentDate_idx" ON "SigningDocument"("customerPartyId", "documentDate");
