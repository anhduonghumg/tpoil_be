-- Hạn mức bán lúc khan hàng.
CREATE TYPE "SalesQuotaPeriod" AS ENUM ('CAMPAIGN', 'DAILY');

CREATE TABLE "SalesQuota" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "productId" UUID NOT NULL,
    "period" "SalesQuotaPeriod" NOT NULL DEFAULT 'CAMPAIGN',
    "quotaQty" DECIMAL(24,6) NOT NULL,
    "startsAt" TIMESTAMPTZ(6) NOT NULL,
    "endsAt" TIMESTAMPTZ(6),
    "closedAt" TIMESTAMPTZ(6),
    "closedById" UUID,
    "note" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "SalesQuota_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SalesQuota_qty_check" CHECK ("quotaQty" >= 0),
    CONSTRAINT "SalesQuota_window_check" CHECK ("endsAt" IS NULL OR "endsAt" > "startsAt")
);
CREATE INDEX "SalesQuota_productId_startsAt_idx" ON "SalesQuota"("productId", "startsAt");
ALTER TABLE "SalesQuota" ADD CONSTRAINT "SalesQuota_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Xin vượt hạn mức trên đơn bán.
ALTER TABLE "SalesOrder"
  ADD COLUMN "quotaOverrideStatus" "SalesOversellStatus",
  ADD COLUMN "quotaOverrideRequestedAt" TIMESTAMPTZ(6),
  ADD COLUMN "quotaOverrideRequestedBy" UUID,
  ADD COLUMN "quotaOverrideRequestNote" TEXT,
  ADD COLUMN "quotaOverrideDecidedAt" TIMESTAMPTZ(6),
  ADD COLUMN "quotaOverrideDecidedBy" UUID,
  ADD COLUMN "quotaOverrideDecisionNote" TEXT;

-- Quyền đặt hạn mức bán: quản lý Sale (Trưởng phòng kinh doanh) và quản trị hệ thống.
INSERT INTO "Permission" ("id", "code", "name", "moduleId", "createdAt", "updatedAt")
SELECT uuid_generate_v7(), 'sales.quota_manage', 'Đặt hạn mức bán (lúc khan hàng)', m."id", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Module" m WHERE m."code" = 'sales'
ON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name", "updatedAt" = CURRENT_TIMESTAMP;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r CROSS JOIN "Permission" p
WHERE r."code" IN ('sale-admin', 'system-admin') AND p."code" = 'sales.quota_manage'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

UPDATE "Permission"
SET "name" = 'Duyệt bán vượt (mượn hàng khách gửi, vượt hạn mức bán)', "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'sales.oversell';
