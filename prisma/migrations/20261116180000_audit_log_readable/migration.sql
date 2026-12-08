-- Nhật ký hệ thống dễ đọc: đối tượng chuẩn, mã/tên hiển thị, tóm tắt, các trường thay đổi đã định dạng.
ALTER TABLE "AuditLog" ALTER COLUMN "entityId" TYPE TEXT USING "entityId"::text;
ALTER TABLE "AuditLog"
    ADD COLUMN "entityType" TEXT,
    ADD COLUMN "entityCode" TEXT,
    ADD COLUMN "entityName" TEXT,
    ADD COLUMN "summary"    TEXT,
    ADD COLUMN "changes"    JSONB,
    ADD COLUMN "source"     TEXT DEFAULT 'WEB';

CREATE INDEX "AuditLog_at_idx" ON "AuditLog"("at");
CREATE INDEX "AuditLog_entityType_entityId_at_idx" ON "AuditLog"("entityType", "entityId", "at");

-- Chuẩn hóa bản ghi cũ: mã module tiếng Việt / hành động chữ thường → mã chuẩn.
UPDATE "AuditLog" SET "entityType" = CASE "moduleCode"
        WHEN 'Khách hàng' THEN 'CUSTOMER'
        WHEN 'Nhóm khách hàng' THEN 'CUSTOMER_GROUP'
        WHEN 'Nhân sự' THEN 'EMPLOYEE'
        WHEN 'Phòng ban' THEN 'DEPARTMENT'
        WHEN 'Hợp đồng' THEN 'CONTRACT'
        WHEN 'Loại hợp đồng' THEN 'CONTRACT_TYPE'
        WHEN 'Người dùng' THEN 'USER'
        ELSE NULL END
WHERE "entityType" IS NULL AND "moduleCode" <> 'BANKING';

UPDATE "AuditLog" SET "entityType" = CASE
        WHEN "action" LIKE 'COMMERCIAL_PAYMENT_%' OR "action" LIKE 'GENERAL_PAYMENT_RECONCIL%' THEN 'BANK_RECONCILIATION'
        WHEN "action" = 'GENERAL_PAYMENT_REQUEST_CANCELLED' THEN 'PAYMENT_REQUEST'
        WHEN "action" = 'GENERAL_PAYMENT_REMOVED' THEN 'PAYMENT'
        WHEN "action" = 'BANK_FEE_SPLIT' THEN 'BANK_TXN'
        WHEN "action" LIKE 'TERM_PAYMENT_BATCH_%' THEN 'TERM_PAYMENT_BATCH'
        ELSE 'BANK_TXN' END
WHERE "entityType" IS NULL AND "moduleCode" = 'BANKING';

UPDATE "AuditLog" SET "action" = UPPER("action") WHERE "action" IN ('create', 'update', 'delete');
-- Lỗi cũ làm "trước khi sửa" luôn là {} — coi như không có.
UPDATE "AuditLog" SET "before" = NULL WHERE "before"::text = '{}';
-- Mã/tên hiển thị cho bản ghi cũ lấy từ dữ liệu sau khi lưu (nếu có).
UPDATE "AuditLog"
SET "entityCode" = COALESCE("after"->>'code', "after"->>'username'),
    "entityName" = COALESCE("after"->>'name', "after"->>'fullName')
WHERE "entityCode" IS NULL AND "after" IS NOT NULL AND jsonb_typeof("after") = 'object' AND "moduleCode" <> 'BANKING';

-- Quyền xem nhật ký hệ thống (mặc định cho system-admin).
WITH system_module AS (
    INSERT INTO "Module" ("id", "code", "name", "createdAt", "updatedAt")
    VALUES (uuid_generate_v7(), 'system', 'Hệ thống', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("code") DO UPDATE SET "updatedAt" = CURRENT_TIMESTAMP
    RETURNING "id"
)
INSERT INTO "Permission" ("id", "code", "name", "moduleId", "createdAt", "updatedAt")
SELECT uuid_generate_v7(), 'system.audit.view', 'Xem nhật ký hệ thống', system_module."id", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM system_module
ON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name", "moduleId" = EXCLUDED."moduleId", "updatedAt" = CURRENT_TIMESTAMP;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT role."id", permission."id"
FROM "Role" role CROSS JOIN "Permission" permission
WHERE role."code" = 'system-admin' AND permission."code" = 'system.audit.view'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
