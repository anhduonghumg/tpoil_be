-- Gửi quyết định điều chỉnh giá tới email Bộ Công Thương (2026-11-25).
-- Cài đặt chung dạng khóa → JSON; khóa đầu tiên là danh sách email nhận của Bộ.
CREATE TABLE "AppSetting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedBy" UUID,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    CONSTRAINT "AppSetting_pkey" PRIMARY KEY ("key")
);

INSERT INTO "AppSetting" ("key", "value", "updatedAt")
VALUES ('price_bulletin.moit_email', '{"to": ["xangdau@moit.gov.vn"], "cc": []}', NOW())
ON CONFLICT ("key") DO NOTHING;

-- Lần gửi gần nhất của từng bảng giá.
ALTER TABLE "PriceBulletin"
    ADD COLUMN "moitEmailSentAt" TIMESTAMPTZ,
    ADD COLUMN "moitEmailSentBy" UUID,
    ADD COLUMN "moitEmailSentTo" TEXT;
