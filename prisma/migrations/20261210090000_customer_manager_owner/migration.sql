-- Người quản lý khách: vai trò phụ trách thứ 5, có lịch sử như các vai trò khác.
-- AlterEnum
ALTER TYPE "public"."CustomerOwnerRole" ADD VALUE 'MANAGER';

-- AlterTable
ALTER TABLE "public"."Party" ADD COLUMN "managerOwnerEmpId" UUID;

-- CreateIndex
CREATE INDEX "Party_managerOwnerEmpId_idx" ON "public"."Party"("managerOwnerEmpId");

-- AddForeignKey
ALTER TABLE "public"."Party" ADD CONSTRAINT "Party_managerOwnerEmpId_fkey" FOREIGN KEY ("managerOwnerEmpId") REFERENCES "public"."Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;
