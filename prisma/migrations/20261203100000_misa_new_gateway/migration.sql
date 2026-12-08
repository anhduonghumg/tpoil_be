-- MISA meInvoice chuyển sang cổng API mới (developer.misa.vn): đăng nhập bằng ClientID +
-- ClientSecret thay cho AppID, token lưu lại để tái dùng, SignType 1 không còn được nhận.

-- AppID của API cũ không dùng được ở cổng mới: đổi tên cột, xóa giá trị để màn cấu hình
-- báo "chưa có ClientID" thay vì gửi một mã sai.
ALTER TABLE "InvoiceProviderConfig" RENAME COLUMN "appId" TO "clientId";
ALTER TABLE "InvoiceProviderConfig" ALTER COLUMN "clientId" SET DEFAULT '';
UPDATE "InvoiceProviderConfig" SET "clientId" = '';

ALTER TABLE "InvoiceProviderConfig"
    ADD COLUMN "clientSecret" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "accessToken" TEXT,
    ADD COLUMN "accessTokenExpiresAt" TIMESTAMPTZ(6);

ALTER TABLE "InvoiceProviderConfig" ALTER COLUMN "signType" SET DEFAULT 2;
UPDATE "InvoiceProviderConfig" SET "signType" = 2 WHERE "signType" = 1;

-- Địa chỉ API cũ (…meinvoice.vn/api/integration) đã thay bằng cổng chung cho cả hai môi trường.
UPDATE "InvoiceProviderConfig"
SET "baseUrl" = 'https://developer.misa.vn/apis/itg/meinvoice'
WHERE "baseUrl" LIKE '%meinvoice.vn/api/integration%';
