-- Danh mục loại thương nhân: loại thương nhân thôi là giá trị cố định của PartyRoleType, chuyển sang bảng
-- MerchantType (thêm / sửa được trên màn Danh mục). PartyRole giữ kỳ hiệu lực với role = MERCHANT + merchantTypeId.

-- CreateTable
CREATE TABLE "public"."MerchantType" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "canSell" BOOLEAN NOT NULL DEFAULT false,
    "canBuy" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MerchantType_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MerchantType_code_key" ON "public"."MerchantType"("code");

-- Các loại đang dùng (TNPP mua và bán, TNDM chỉ mua của họ, còn lại chỉ bán cho họ).
INSERT INTO "public"."MerchantType" ("code", "name", "canSell", "canBuy", "sortOrder") VALUES
    ('TNPP', 'Thương nhân phân phối', true, true, 10),
    ('TNDM', 'Thương nhân đầu mối', false, true, 20),
    ('TNDL', 'Thương nhân đại lý', true, false, 30),
    ('MBTTBB', 'Mua bán trực tiếp bán buôn', true, false, 40),
    ('MBTTBL', 'Mua bán trực tiếp bán lẻ', true, false, 50);

-- AlterTable
ALTER TABLE "public"."PartyRole" ADD COLUMN "merchantTypeId" UUID;

-- Cùng đối tác, cùng ngày bắt đầu có hai loại (đổi loại ngay trong ngày): sau khi gộp về role MERCHANT sẽ trùng
-- khóa (partyId, role, validFrom). Giữ dòng đang hiệu lực / ghi sau cùng, bỏ dòng bị thay thế trong ngày.
DELETE FROM "public"."PartyRole" r
USING "public"."PartyRole" k
WHERE r."partyId" = k."partyId" AND r."validFrom" = k."validFrom" AND r."id" <> k."id"
  AND r."role"::text IN ('TNPP', 'TNDM', 'TNDL', 'MBTTBB', 'MBTTBL')
  AND k."role"::text IN ('TNPP', 'TNDM', 'TNDL', 'MBTTBB', 'MBTTBL')
  AND (
    (k."validTo" IS NULL AND r."validTo" IS NOT NULL)
    OR ((k."validTo" IS NULL) = (r."validTo" IS NULL) AND (k."createdAt", k."id") > (r."createdAt", r."id"))
  );

UPDATE "public"."PartyRole" r SET "merchantTypeId" = t."id"
FROM "public"."MerchantType" t
WHERE r."role"::text = t."code";

-- AlterEnum: bỏ 5 loại cố định, thêm MERCHANT.
CREATE TYPE "public"."PartyRoleType_new" AS ENUM ('MERCHANT', 'CUSTOMER', 'SUPPLIER', 'INTERNAL_COMPANY', 'INVENTORY_OWNER', 'WAREHOUSE_OPERATOR', 'WAREHOUSE_LESSOR', 'SHIP_OWNER', 'SEA_CARRIER', 'ROAD_CARRIER', 'SURVEYOR', 'SHIPPING_AGENT', 'INSURER', 'STORAGE_LESSOR', 'OTHER');
ALTER TABLE "public"."PartyRole" ALTER COLUMN "role" TYPE "public"."PartyRoleType_new"
    USING (CASE WHEN "role"::text IN ('TNPP', 'TNDM', 'TNDL', 'MBTTBB', 'MBTTBL') THEN 'MERCHANT' ELSE "role"::text END)::"public"."PartyRoleType_new";
ALTER TYPE "public"."PartyRoleType" RENAME TO "PartyRoleType_old";
ALTER TYPE "public"."PartyRoleType_new" RENAME TO "PartyRoleType";
DROP TYPE "public"."PartyRoleType_old";

-- Dòng MERCHANT phải có loại, dòng khác thì không.
ALTER TABLE "public"."PartyRole" ADD CONSTRAINT "PartyRole_merchantType_check"
    CHECK (("role" = 'MERCHANT') = ("merchantTypeId" IS NOT NULL));

-- CreateIndex
CREATE INDEX "PartyRole_merchantTypeId_idx" ON "public"."PartyRole"("merchantTypeId");

-- AddForeignKey
ALTER TABLE "public"."PartyRole" ADD CONSTRAINT "PartyRole_merchantTypeId_fkey" FOREIGN KEY ("merchantTypeId") REFERENCES "public"."MerchantType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
