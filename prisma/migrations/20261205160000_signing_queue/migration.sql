-- Hàng chờ ký: "In (KS)" tạo bản chờ ký (PENDING) để người có quyền ký hàng loạt ở màn Ký số.
-- Chứng từ không chỉ là đơn (bảng kê, biên bản theo khách + kỳ) nên định danh đổi sang chuỗi.

ALTER TABLE "SigningDocument" RENAME COLUMN "sourceId" TO "sourceKey";
ALTER TABLE "SigningDocument" ALTER COLUMN "sourceKey" TYPE TEXT USING "sourceKey"::text;
UPDATE "SigningDocument" SET "sourceType" = 'SALES_ORDER' WHERE "sourceType" = 'SALES_ORDER_RETAIL';

ALTER TABLE "SigningDocument"
    ADD COLUMN "params" JSONB,
    ADD COLUMN "customerPartyId" UUID,
    ADD COLUMN "documentNo" TEXT,
    ADD COLUMN "startedAt" TIMESTAMPTZ(6),
    ADD COLUMN "cancelledById" UUID,
    ADD COLUMN "cancelledAt" TIMESTAMPTZ(6),
    ALTER COLUMN "unsignedHash" DROP NOT NULL;

ALTER TABLE "SigningDocument" DROP CONSTRAINT "SigningDocument_status_check";
ALTER TABLE "SigningDocument" DROP CONSTRAINT "SigningDocument_file_check";
ALTER TABLE "SigningDocument"
    ADD CONSTRAINT "SigningDocument_status_check" CHECK (
        ("party" = 'SELLER' AND "status" IN ('PENDING', 'SIGNING', 'SIGNED', 'FAILED', 'CANCELLED')) OR
        ("party" = 'BUYER' AND "status" IN ('VALID', 'NEEDS_REVIEW', 'ACCEPTED', 'REJECTED', 'INVALID'))
    ),
    ADD CONSTRAINT "SigningDocument_file_check" CHECK (
        "status" IN ('PENDING', 'SIGNING', 'CANCELLED', 'FAILED', 'INVALID')
        OR ("driveFileId" IS NOT NULL AND "signedHash" IS NOT NULL AND "unsignedHash" IS NOT NULL)
    );

DROP INDEX IF EXISTS "SigningDocument_sourceType_sourceId_createdAt_idx";
CREATE INDEX "SigningDocument_sourceType_sourceKey_createdAt_idx" ON "SigningDocument"("sourceType", "sourceKey", "createdAt");
CREATE INDEX "SigningDocument_party_status_createdAt_idx" ON "SigningDocument"("party", "status", "createdAt");
CREATE INDEX "SigningDocument_customerPartyId_idx" ON "SigningDocument"("customerPartyId");
-- Mỗi chứng từ chỉ một bản đang chờ ký / đang ký: bấm "In (KS)" lần nữa không tạo dòng mới.
CREATE UNIQUE INDEX "SigningDocument_one_pending_per_source" ON "SigningDocument"("sourceType", "sourceKey")
    WHERE "party" = 'SELLER' AND "status" IN ('PENDING', 'SIGNING');
