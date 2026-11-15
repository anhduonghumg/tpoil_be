-- Mẫu đơn đặt hàng theo NCC + cột riêng của mẫu Hải Linh + số phụ lục trên hồ sơ TERM.
ALTER TABLE "TermPurchaseProfile" ADD COLUMN IF NOT EXISTS "appendixNo" TEXT;

ALTER TABLE "PurchaseTermOrderDocument" ADD COLUMN IF NOT EXISTS "templateCode" TEXT NOT NULL DEFAULT 'STANDARD';
ALTER TABLE "PurchaseTermOrderDocument" ADD COLUMN IF NOT EXISTS "contractDate" DATE;

ALTER TABLE "PurchaseTermOrderDocumentLine" ADD COLUMN IF NOT EXISTS "retailPriceVndPerLiter" DECIMAL(18,2);
ALTER TABLE "PurchaseTermOrderDocumentLine" ADD COLUMN IF NOT EXISTS "discountVndPerLiter" DECIMAL(18,2);
ALTER TABLE "PurchaseTermOrderDocumentLine" ADD COLUMN IF NOT EXISTS "warehouseText" TEXT;
