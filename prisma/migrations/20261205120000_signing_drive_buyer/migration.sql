-- File ký số chuyển sang Google Drive (DB chỉ giữ mã file + mã băm) và thêm bản khách (bên mua) ký.

-- Bản đã ký đang nằm trong DB không thể tự chuyển lên Drive bằng SQL. Ký số chưa từng bật trên giao diện
-- nên không có dòng nào; nếu có thì dừng hẳn thay vì âm thầm làm mất file.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM "SigningDocument" WHERE "signedPdf" IS NOT NULL) THEN
        RAISE EXCEPTION 'SigningDocument còn PDF lưu trong DB — chuyển lên Drive trước khi chạy migration này';
    END IF;
END $$;

ALTER TABLE "SigningDocument" DROP CONSTRAINT "SigningDocument_status_check";
ALTER TABLE "SigningDocument" DROP COLUMN "signedPdf";
ALTER TABLE "SigningDocument"
    ADD COLUMN "party" VARCHAR(10) NOT NULL DEFAULT 'SELLER',
    ADD COLUMN "parentId" UUID,
    ADD COLUMN "channel" VARCHAR(20) NOT NULL DEFAULT 'EASYSIGN',
    ADD COLUMN "fileSize" INTEGER,
    ADD COLUMN "fileName" TEXT,
    ADD COLUMN "originalFilename" TEXT,
    ADD COLUMN "driveFileId" TEXT,
    ADD COLUMN "driveFolderId" TEXT,
    ADD COLUMN "signerTaxCode" VARCHAR(20),
    ADD COLUMN "reviewedById" UUID,
    ADD COLUMN "reviewedAt" TIMESTAMPTZ(6),
    ADD COLUMN "reviewNote" TEXT;
ALTER TABLE "SigningDocument"
    ADD CONSTRAINT "SigningDocument_party_check" CHECK ("party" IN ('SELLER', 'BUYER')),
    ADD CONSTRAINT "SigningDocument_channel_check" CHECK ("channel" IN ('EASYSIGN', 'STAFF_UPLOAD', 'CUSTOMER_LINK')),
    ADD CONSTRAINT "SigningDocument_status_check" CHECK (
        ("party" = 'SELLER' AND "status" IN ('SIGNED', 'FAILED')) OR
        ("party" = 'BUYER' AND "status" IN ('VALID', 'NEEDS_REVIEW', 'ACCEPTED', 'REJECTED', 'INVALID'))
    ),
    -- Bản đã nhận (không phải lần hỏng) phải có file trên Drive.
    ADD CONSTRAINT "SigningDocument_file_check" CHECK (
        "status" IN ('FAILED', 'INVALID') OR ("driveFileId" IS NOT NULL AND "signedHash" IS NOT NULL)
    );

ALTER TABLE "SigningDocument" ADD CONSTRAINT "SigningDocument_parentId_fkey"
    FOREIGN KEY ("parentId") REFERENCES "SigningDocument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "SigningDocument_parentId_idx" ON "SigningDocument"("parentId");
CREATE INDEX "SigningDocument_signedHash_idx" ON "SigningDocument"("signedHash");

CREATE TABLE "SigningTrustedRoot" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "subject" TEXT NOT NULL,
    "fingerprintSha256" CHAR(64) NOT NULL,
    "der" BYTEA NOT NULL,
    "validFrom" TIMESTAMPTZ(6) NOT NULL,
    "validTo" TIMESTAMPTZ(6) NOT NULL,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SigningTrustedRoot_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SigningTrustedRoot_fingerprintSha256_key" ON "SigningTrustedRoot"("fingerprintSha256");
