-- Đề nghị thanh toán phí bảo hiểm hàng hóa: dùng luồng "Chi khác" (GeneralPaymentRequest),
-- gắn nguồn là dòng bảo hiểm của lệnh thuê tàu, kèm câu chữ phiếu in sửa được theo mẫu.
ALTER TYPE "GeneralPaymentRequestCategory" ADD VALUE IF NOT EXISTS 'CARGO_INSURANCE';

ALTER TABLE "GeneralPaymentRequest" ADD COLUMN IF NOT EXISTS "sourceType" TEXT;
ALTER TABLE "GeneralPaymentRequest" ADD COLUMN IF NOT EXISTS "sourceId" UUID;
ALTER TABLE "GeneralPaymentRequest" ADD COLUMN IF NOT EXISTS "requesterName" TEXT;
ALTER TABLE "GeneralPaymentRequest" ADD COLUMN IF NOT EXISTS "requesterDepartment" TEXT;
ALTER TABLE "GeneralPaymentRequest" ADD COLUMN IF NOT EXISTS "printContent" JSONB;
CREATE INDEX IF NOT EXISTS "GeneralPaymentRequest_sourceType_sourceId_idx" ON "GeneralPaymentRequest"("sourceType", "sourceId");

CREATE TABLE IF NOT EXISTS "PaymentRequestPrintTemplate" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "content" JSONB NOT NULL,
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PaymentRequestPrintTemplate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentRequestPrintTemplate_code_key" ON "PaymentRequestPrintTemplate"("code");

-- Mẫu mặc định chép từ sheet "BH" của file "File Đề nghị tt.xlsx".
INSERT INTO "PaymentRequestPrintTemplate" ("code", "name", "content", "updatedAt")
VALUES (
    'CARGO_INSURANCE',
    'Đề nghị thanh toán phí bảo hiểm hàng hóa',
    '{
        "title": "PHIẾU ĐỀ NGHỊ THANH TOÁN",
        "place": "Thanh Hoá",
        "recipients": ["- Ban Giám đốc", "- Các phòng ban liên quan"],
        "summary": "Thanh toán phí bảo hiểm hàng hoá chuyến tàu mua {hang_hoa}",
        "lineContent": "Thanh toán phí bảo hiểm hàng hoá chuyến tàu {hang_hoa} - phương tiện chở hàng : {tau}",
        "lineNote": "{ma_term}",
        "commitment": "Tôi xin cam đoan chịu hoàn toàn trách nhiệm trước công ty và pháp luật về nội dung kê khai nêu trên",
        "signers": [
            {"title": "Người đề nghị", "name": "{nguoi_de_nghi}"},
            {"title": "Kế toán phụ trách", "name": "Hoàng Thị Hồng"},
            {"title": "Kế toán trưởng", "name": "Đào Thị Thơ"},
            {"title": "P. Giám đốc", "name": ""}
        ]
    }'::jsonb,
    CURRENT_TIMESTAMP
)
ON CONFLICT ("code") DO NOTHING;

-- Quyền duyệt của kế toán trưởng.
WITH operations_module AS (
    INSERT INTO "Module" ("id", "code", "name", "createdAt", "updatedAt")
    VALUES (uuid_generate_v7(), 'operations', 'Vận hành', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("code") DO UPDATE SET "updatedAt" = CURRENT_TIMESTAMP
    RETURNING "id"
)
INSERT INTO "Permission" ("id", "code", "name", "moduleId", "createdAt", "updatedAt")
SELECT uuid_generate_v7(), 'operations.payment_requests.approve', 'Duyệt đề nghị thanh toán chi phí tàu (bảo hiểm hàng hóa)', operations_module."id", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM operations_module
ON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name", "updatedAt" = CURRENT_TIMESTAMP;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT role."id", permission."id"
FROM "Role" role
CROSS JOIN "Permission" permission
WHERE role."code" IN ('accountant-admin', 'system-admin')
  AND permission."code" = 'operations.payment_requests.approve'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
