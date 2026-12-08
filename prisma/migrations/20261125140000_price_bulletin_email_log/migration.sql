-- Nhật ký gửi quyết định điều chỉnh giá qua email (2026-11-25): mỗi lần gửi một dòng, cả lỗi.
CREATE TABLE "PriceBulletinEmailLog" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "bulletinId" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "fromAddr" TEXT,
    "toAddr" TEXT NOT NULL,
    "ccAddr" TEXT,
    "subject" TEXT NOT NULL,
    "error" TEXT,
    "serverResponse" TEXT,
    "messageId" TEXT,
    "sentBy" UUID,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PriceBulletinEmailLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PriceBulletinEmailLog_bulletinId_createdAt_idx" ON "PriceBulletinEmailLog"("bulletinId", "createdAt");

ALTER TABLE "PriceBulletinEmailLog" ADD CONSTRAINT "PriceBulletinEmailLog_bulletinId_fkey"
    FOREIGN KEY ("bulletinId") REFERENCES "PriceBulletin"("id") ON DELETE CASCADE ON UPDATE CASCADE;
