-- Danh mục nguồn gốc hàng hóa (Mua hàng) + đơn TERM chọn nguồn gốc.
CREATE TABLE IF NOT EXISTS "GoodsOrigin" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GoodsOrigin_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "GoodsOrigin_code_key" ON "GoodsOrigin"("code");

ALTER TABLE "TermPurchaseProfile" ADD COLUMN IF NOT EXISTS "goodsOriginId" UUID;
CREATE INDEX IF NOT EXISTS "TermPurchaseProfile_goodsOriginId_idx" ON "TermPurchaseProfile"("goodsOriginId");
ALTER TABLE "TermPurchaseProfile" ADD CONSTRAINT "TermPurchaseProfile_goodsOriginId_fkey"
    FOREIGN KEY ("goodsOriginId") REFERENCES "GoodsOrigin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
