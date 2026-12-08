-- Lịch sử người phụ trách khách (có ngày áp dụng) + người phụ trách của từng bộ chứng từ tháng.
-- CreateEnum
CREATE TYPE "public"."CustomerOwnerRole" AS ENUM ('SALES', 'ACCOUNTING', 'DOCUMENT', 'LEGAL');

-- AlterTable
ALTER TABLE "public"."DocumentCheckSet" ADD COLUMN     "accountingOwnerEmpId" UUID,
ADD COLUMN     "documentOwnerEmpId" UUID,
ADD COLUMN     "salesOwnerEmpId" UUID;

-- CreateTable
CREATE TABLE "public"."CustomerOwnerChange" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "partyId" UUID NOT NULL,
    "role" "public"."CustomerOwnerRole" NOT NULL,
    "employeeId" UUID,
    "previousEmployeeId" UUID,
    "effectiveFrom" DATE NOT NULL,
    "source" VARCHAR(20) NOT NULL DEFAULT 'EDIT',
    "changedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerOwnerChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CustomerOwnerChange_partyId_role_effectiveFrom_idx" ON "public"."CustomerOwnerChange"("partyId", "role", "effectiveFrom");

-- CreateIndex
CREATE INDEX "DocumentCheckSet_salesOwnerEmpId_month_idx" ON "public"."DocumentCheckSet"("salesOwnerEmpId", "month");

-- CreateIndex
CREATE INDEX "DocumentCheckSet_accountingOwnerEmpId_month_idx" ON "public"."DocumentCheckSet"("accountingOwnerEmpId", "month");

-- AddForeignKey
ALTER TABLE "public"."DocumentCheckSet" ADD CONSTRAINT "DocumentCheckSet_salesOwnerEmpId_fkey" FOREIGN KEY ("salesOwnerEmpId") REFERENCES "public"."Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DocumentCheckSet" ADD CONSTRAINT "DocumentCheckSet_accountingOwnerEmpId_fkey" FOREIGN KEY ("accountingOwnerEmpId") REFERENCES "public"."Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DocumentCheckSet" ADD CONSTRAINT "DocumentCheckSet_documentOwnerEmpId_fkey" FOREIGN KEY ("documentOwnerEmpId") REFERENCES "public"."Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."CustomerOwnerChange" ADD CONSTRAINT "CustomerOwnerChange_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "public"."Party"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."CustomerOwnerChange" ADD CONSTRAINT "CustomerOwnerChange_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "public"."Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Mốc đầu: người phụ trách hiện tại coi như phụ trách từ trước tới nay (lịch sử thật chỉ có từ khi có bảng này;
-- tháng cũ vẫn ra đúng người quản lý / kế toán nhờ lấy từ đơn bán và hóa đơn của tháng đó).
INSERT INTO "CustomerOwnerChange" ("partyId", "role", "employeeId", "effectiveFrom", "source")
SELECT p."id", 'SALES', p."salesOwnerEmpId", DATE '2000-01-01', 'BACKFILL'
FROM "Party" p WHERE p."salesOwnerEmpId" IS NOT NULL;

INSERT INTO "CustomerOwnerChange" ("partyId", "role", "employeeId", "effectiveFrom", "source")
SELECT p."id", 'ACCOUNTING', p."accountingOwnerEmpId", DATE '2000-01-01', 'BACKFILL'
FROM "Party" p WHERE p."accountingOwnerEmpId" IS NOT NULL;

INSERT INTO "CustomerOwnerChange" ("partyId", "role", "employeeId", "effectiveFrom", "source")
SELECT p."id", 'DOCUMENT', p."documentOwnerEmpId", DATE '2000-01-01', 'BACKFILL'
FROM "Party" p WHERE p."documentOwnerEmpId" IS NOT NULL;

INSERT INTO "CustomerOwnerChange" ("partyId", "role", "employeeId", "effectiveFrom", "source")
SELECT p."id", 'LEGAL', p."legalOwnerEmpId", DATE '2000-01-01', 'BACKFILL'
FROM "Party" p WHERE p."legalOwnerEmpId" IS NOT NULL;
