-- File ký số: bản gốc lưu trên VPS (nén, bản khách ký chỉ lưu phần nối thêm); Google Drive thành bản sao chạy nền.
ALTER TABLE "SigningDocument"
    ADD COLUMN "storageKey" TEXT,
    ADD COLUMN "drivePath" TEXT,
    ADD COLUMN "driveSyncedAt" TIMESTAMPTZ(6),
    ADD COLUMN "driveError" TEXT;

-- Bản đã ký trước đây chỉ có trên Drive: coi như đã đồng bộ (gốc vẫn đọc được từ Drive).
UPDATE "SigningDocument" SET "driveSyncedAt" = "completedAt" WHERE "driveFileId" IS NOT NULL;

ALTER TABLE "SigningDocument" DROP CONSTRAINT "SigningDocument_file_check";
ALTER TABLE "SigningDocument" ADD CONSTRAINT "SigningDocument_file_check" CHECK (
    "status" IN ('PENDING', 'SIGNING', 'CANCELLED', 'FAILED', 'INVALID')
    OR (("storageKey" IS NOT NULL OR "driveFileId" IS NOT NULL) AND "signedHash" IS NOT NULL AND "unsignedHash" IS NOT NULL)
);
-- Worker tìm bản chưa lên Drive.
CREATE INDEX "SigningDocument_drive_pending_idx" ON "SigningDocument"("createdAt")
    WHERE "storageKey" IS NOT NULL AND "driveSyncedAt" IS NULL;
