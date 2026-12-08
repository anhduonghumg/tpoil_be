-- Quyền Theo dõi chứng từ: đánh dấu gửi thư / nhận bản giấy (kinh doanh + kế toán), kế toán xác nhận bộ đủ.
INSERT INTO "Permission" ("id", "code", "name", "moduleId", "createdAt", "updatedAt")
SELECT uuid_generate_v7(), v.code, v.name, m."id", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Module" m
CROSS JOIN (VALUES
    ('sales.document.track', 'Theo dõi chứng từ: đánh dấu gửi thư, nhận bản giấy khách ký'),
    ('sales.document.confirm', 'Kế toán xác nhận bộ chứng từ tháng đủ / chưa đủ')
) AS v(code, name)
WHERE m."code" = 'sales'
ON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name", "updatedAt" = CURRENT_TIMESTAMP;

-- Đánh dấu gửi / nhận: vai trò có quyền sửa đơn bán (kinh doanh) và các vai trò kế toán.
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT DISTINCT r."id", p."id"
FROM "Role" r
CROSS JOIN "Permission" p
WHERE p."code" = 'sales.document.track'
  AND (
    r."code" IN ('system-admin', 'accountant-admin', 'accountant-general', 'accountant-debt')
    OR EXISTS (
      SELECT 1 FROM "RolePermission" rp JOIN "Permission" sp ON sp."id" = rp."permissionId"
      WHERE rp."roleId" = r."id" AND sp."code" = 'sales.update'
    )
  )
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- Xác nhận bộ đủ: Kế toán trưởng, Kế toán tổng hợp, Kế toán công nợ (và quản trị).
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
CROSS JOIN "Permission" p
WHERE p."code" = 'sales.document.confirm'
  AND r."code" IN ('system-admin', 'accountant-admin', 'accountant-general', 'accountant-debt')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
