CREATE TABLE "SigningDocument" (
    "id" UUID NOT NULL,
    "sourceType" VARCHAR(80) NOT NULL,
    "sourceId" UUID NOT NULL,
    "sourceHash" CHAR(64) NOT NULL,
    "title" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'VNPT',
    "status" TEXT NOT NULL DEFAULT 'PREPARED',
    "preparedPdf" BYTEA NOT NULL,
    "preparedHash" CHAR(64) NOT NULL,
    "signedPdf" BYTEA,
    "signedHash" CHAR(64),
    "cmsHash" CHAR(64),
    "certificate" JSONB,
    "createdById" UUID NOT NULL,
    "completedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "completedAt" TIMESTAMPTZ(6),
    CONSTRAINT "SigningDocument_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SigningDocument_status_check" CHECK ("status" IN ('PREPARED', 'SIGNED'))
);
CREATE INDEX "SigningDocument_sourceType_sourceId_createdAt_idx"
    ON "SigningDocument"("sourceType", "sourceId", "createdAt");

-- Signing is an explicit permission; do not grant it to every sales editor.
INSERT INTO "Permission" ("id", "code", "name", "moduleId", "createdAt", "updatedAt")
SELECT uuid_generate_v7(), 'sales.sign', 'Ký số tài liệu đơn bán', "id", now(), now()
FROM "Module" WHERE "code" = 'sales'
ON CONFLICT ("code") DO NOTHING;
