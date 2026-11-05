-- Lịch sử áp dụng thuế GTGT theo khoảng thời gian.
CREATE TABLE "VatRatePeriod" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "vatRateId" UUID NOT NULL,
  "effectiveFrom" DATE NOT NULL,
  "effectiveTo" DATE,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VatRatePeriod_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "VatRatePeriod_range_check" CHECK ("effectiveTo" IS NULL OR "effectiveTo" >= "effectiveFrom")
);

CREATE INDEX "VatRatePeriod_effectiveFrom_effectiveTo_idx" ON "VatRatePeriod"("effectiveFrom", "effectiveTo");
CREATE INDEX "VatRatePeriod_vatRateId_idx" ON "VatRatePeriod"("vatRateId");

ALTER TABLE "VatRatePeriod"
  ADD CONSTRAINT "VatRatePeriod_vatRateId_fkey"
  FOREIGN KEY ("vatRateId") REFERENCES "VatRate"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Khởi tạo: mức "VAT hiện tại" đang dùng thành một mốc mở, tính từ ngày tạo mức thuế đó.
-- Ngày bắt đầu thực tế cần được người dùng chỉnh lại trên màn Danh mục thuế.
INSERT INTO "VatRatePeriod" ("vatRateId", "effectiveFrom", "note", "updatedAt")
SELECT "id", "createdAt"::date, 'Khởi tạo từ VAT hiện tại — cần cập nhật ngày bắt đầu thực tế', CURRENT_TIMESTAMP
FROM "VatRate"
WHERE "isDefault" = true;
