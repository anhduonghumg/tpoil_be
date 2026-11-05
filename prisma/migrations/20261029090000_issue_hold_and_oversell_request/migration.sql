-- Chờ mở xuất: hàng nhập kho được bán nhưng chưa được xuất cho tới khi quản lý kho mở xuất.
ALTER TABLE "GoodsReceipt"
  ADD COLUMN "issueHeld" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "issueReleasedAt" TIMESTAMPTZ(6),
  ADD COLUMN "issueReleasedById" UUID;

-- Xin bán vượt: Sale gửi, quản lý Sale cho phép / không cho phép.
CREATE TYPE "SalesOversellStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED');
ALTER TABLE "SalesOrder"
  ADD COLUMN "oversellStatus" "SalesOversellStatus",
  ADD COLUMN "oversellRequestedAt" TIMESTAMPTZ(6),
  ADD COLUMN "oversellRequestedBy" UUID,
  ADD COLUMN "oversellRequestNote" TEXT,
  ADD COLUMN "oversellDecidedAt" TIMESTAMPTZ(6),
  ADD COLUMN "oversellDecidedBy" UUID,
  ADD COLUMN "oversellDecisionNote" TEXT;

-- Quyền bán vượt chuyển từ quản lý kho sang quản lý Sale (Trưởng phòng kinh doanh).
UPDATE "Permission"
SET "name" = 'Duyệt bán vượt (cho Sale mượn hàng khách gửi, bù sau)', "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'sales.oversell';

DELETE FROM "RolePermission"
WHERE "permissionId" = (SELECT "id" FROM "Permission" WHERE "code" = 'sales.oversell')
  AND "roleId" IN (SELECT "id" FROM "Role" WHERE "code" = 'warehouse-admin');

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT role."id", oversell."id"
FROM "Role" role
CROSS JOIN "Permission" oversell
WHERE role."code" = 'sale-admin' AND oversell."code" = 'sales.oversell'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
