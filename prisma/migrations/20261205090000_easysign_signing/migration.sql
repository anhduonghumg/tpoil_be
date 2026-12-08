-- Ký số chuyển từ VNPT-CA Plugin (ký ở trình duyệt bằng USB token) sang EasySign (ký HSM qua API).

CREATE TYPE "SigningEnvironment" AS ENUM ('TEST', 'PRODUCTION');

-- Phiên "chuẩn bị ký" của VNPT chưa ký xong là rác (đã hết hạn sau 30 phút). Bản đã ký thì giữ.
DELETE FROM "SigningDocument" WHERE "status" <> 'SIGNED';

ALTER TABLE "SigningDocument" DROP CONSTRAINT "SigningDocument_status_check";
ALTER TABLE "SigningDocument"
    DROP COLUMN "preparedPdf",
    DROP COLUMN "cmsHash",
    DROP COLUMN "expiresAt",
    DROP COLUMN "completedById";
ALTER TABLE "SigningDocument" RENAME COLUMN "preparedHash" TO "unsignedHash";
ALTER TABLE "SigningDocument"
    ALTER COLUMN "provider" SET DEFAULT 'EASYSIGN',
    ALTER COLUMN "status" SET DEFAULT 'SIGNED',
    ADD COLUMN "environment" "SigningEnvironment",
    ADD COLUMN "certificateId" UUID,
    ADD COLUMN "verification" JSONB,
    ADD COLUMN "error" TEXT;
ALTER TABLE "SigningDocument"
    ADD CONSTRAINT "SigningDocument_status_check" CHECK ("status" IN ('SIGNED', 'FAILED'));

CREATE TABLE "SigningProviderConfig" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "environment" "SigningEnvironment" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "provider" TEXT NOT NULL DEFAULT 'EASYSIGN',
    "baseUrl" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "password" TEXT NOT NULL,
    "updatedById" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "SigningProviderConfig_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SigningProviderConfig_environment_key" ON "SigningProviderConfig"("environment");

CREATE TABLE "SigningCertificate" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "environment" "SigningEnvironment" NOT NULL,
    "label" TEXT NOT NULL,
    "serial" TEXT NOT NULL,
    "pin" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "validFrom" TIMESTAMPTZ(6) NOT NULL,
    "validTo" TIMESTAMPTZ(6) NOT NULL,
    "templateId" INTEGER,
    "templateName" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" UUID,
    "updatedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "SigningCertificate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SigningCertificate_environment_serial_key" ON "SigningCertificate"("environment", "serial");
ALTER TABLE "SigningCertificate" ADD CONSTRAINT "SigningCertificate_environment_fkey"
    FOREIGN KEY ("environment") REFERENCES "SigningProviderConfig"("environment") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "SigningCertificateUser" (
    "certificateId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    CONSTRAINT "SigningCertificateUser_pkey" PRIMARY KEY ("certificateId", "userId")
);
CREATE INDEX "SigningCertificateUser_userId_idx" ON "SigningCertificateUser"("userId");
ALTER TABLE "SigningCertificateUser" ADD CONSTRAINT "SigningCertificateUser_certificateId_fkey"
    FOREIGN KEY ("certificateId") REFERENCES "SigningCertificate"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SigningCertificateUser" ADD CONSTRAINT "SigningCertificateUser_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SigningDocument" ADD CONSTRAINT "SigningDocument_certificateId_fkey"
    FOREIGN KEY ("certificateId") REFERENCES "SigningCertificate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Quyền cấu hình ký số (kết nối + chứng thư + người được ký) — tách khỏi quyền ký.
WITH system_module AS (
    INSERT INTO "Module" ("id", "code", "name", "createdAt", "updatedAt")
    VALUES (uuid_generate_v7(), 'system', 'Hệ thống', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("code") DO UPDATE SET "updatedAt" = CURRENT_TIMESTAMP
    RETURNING "id"
)
INSERT INTO "Permission" ("id", "code", "name", "moduleId", "createdAt", "updatedAt")
SELECT uuid_generate_v7(), 'system.signing.configure', 'Cấu hình ký số HSM', system_module."id", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM system_module
ON CONFLICT ("code") DO UPDATE
SET "name" = EXCLUDED."name", "moduleId" = EXCLUDED."moduleId", "updatedAt" = CURRENT_TIMESTAMP;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT role."id", permission."id"
FROM "Role" role
CROSS JOIN "Permission" permission
WHERE role."code" = 'system-admin'
  AND permission."code" = 'system.signing.configure'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
