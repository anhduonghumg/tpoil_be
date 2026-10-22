-- Cho phép bán vượt: lấy hàng đơn lô khách chưa rút (kể cả lô đã xuất hóa đơn) để bán cho
-- đơn khác, bù sau bằng hàng mua về hoặc hàng chuyển từ kho khác.

-- Phiếu lấy từ đơn lô đã xuất hóa đơn: hàng của khách gửi tại kho.
ALTER TABLE "SalesHoldReallocation" ADD COLUMN "donorInvoiced" BOOLEAN NOT NULL DEFAULT false;

-- Giá vốn bù tách phần cước chuyển kho và hao hụt (chỉ dùng cho báo cáo quản trị).
ALTER TABLE "SalesHoldReallocationBackfill"
  ADD COLUMN "freightUnitCost" DECIMAL(24,8) NOT NULL DEFAULT 0,
  ADD COLUMN "lossUnitCost" DECIMAL(24,8) NOT NULL DEFAULT 0,
  ADD COLUMN "sourceMovementId" UUID;

-- Quyền "Cho phép bán vượt": mặc định cho quản trị hệ thống và các vai trò quản lý kho (đang có
-- quyền quản lý kho vận hành). Gán thêm cho vai trò khác qua màn phân quyền.
WITH sales_module AS (
    INSERT INTO "Module" ("id", "code", "name", "createdAt", "updatedAt")
    VALUES (uuid_generate_v7(), 'sales', 'Bán hàng', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("code") DO UPDATE SET "updatedAt" = CURRENT_TIMESTAMP
    RETURNING "id"
)
INSERT INTO "Permission" ("id", "code", "name", "moduleId", "createdAt", "updatedAt")
SELECT uuid_generate_v7(), 'sales.oversell', 'Cho phép bán vượt (lấy hàng đơn lô khách chưa rút, bù sau)', sales_module."id", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM sales_module
ON CONFLICT ("code") DO UPDATE
SET "name" = EXCLUDED."name", "moduleId" = EXCLUDED."moduleId", "updatedAt" = CURRENT_TIMESTAMP;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT DISTINCT role_permission."roleId", oversell."id"
FROM "RolePermission" role_permission
JOIN "Permission" warehouse_manage ON warehouse_manage."id" = role_permission."permissionId"
CROSS JOIN "Permission" oversell
WHERE warehouse_manage."code" = 'operations.warehouse.manage'
  AND oversell."code" = 'sales.oversell'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT role."id", oversell."id"
FROM "Role" role
CROSS JOIN "Permission" oversell
WHERE role."code" = 'system-admin' AND oversell."code" = 'sales.oversell'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
