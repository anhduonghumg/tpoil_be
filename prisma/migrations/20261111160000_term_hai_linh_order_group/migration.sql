-- Hải Linh: nhóm các hồ sơ (mỗi sản phẩm một hồ sơ) cùng một đề nghị mua hàng.
ALTER TABLE "TermPurchaseProfile" ADD COLUMN IF NOT EXISTS "orderGroupId" UUID;
CREATE INDEX IF NOT EXISTS "TermPurchaseProfile_orderGroupId_idx" ON "TermPurchaseProfile"("orderGroupId");
