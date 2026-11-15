-- Hộp việc theo luồng: hồ sơ, việc, nhật ký việc, cấu hình thời gian dự kiến. Thêm ngày tàu cập thực tế.
-- CreateEnum
CREATE TYPE "WorkflowTaskStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'DONE', 'CANCELLED');

-- AlterTable
ALTER TABLE "PurchaseShipment" ADD COLUMN     "arrivedAt" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "WorkflowCase" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "flowCode" TEXT NOT NULL,
    "caseId" UUID NOT NULL,
    "caseCode" TEXT NOT NULL,
    "title" TEXT,
    "openedAt" TIMESTAMPTZ(6) NOT NULL,
    "completedAt" TIMESTAMPTZ(6),
    "cancelledAt" TIMESTAMPTZ(6),
    "projectedEndAt" TIMESTAMPTZ(6),
    "meta" JSONB,
    "lastSyncedAt" TIMESTAMPTZ(6) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "WorkflowCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowTask" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "workflowCaseId" UUID NOT NULL,
    "flowCode" TEXT NOT NULL,
    "caseId" UUID NOT NULL,
    "stepKey" TEXT NOT NULL,
    "track" TEXT NOT NULL,
    "departmentKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "detail" TEXT,
    "note" TEXT,
    "status" "WorkflowTaskStatus" NOT NULL DEFAULT 'OPEN',
    "assigneeUserId" UUID,
    "availableAt" TIMESTAMPTZ(6) NOT NULL,
    "expectedAt" TIMESTAMPTZ(6) NOT NULL,
    "startedAt" TIMESTAMPTZ(6),
    "doneAt" TIMESTAMPTZ(6),
    "cancelledAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "WorkflowTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowTaskEvent" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "taskId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "actorUserId" UUID,
    "note" TEXT,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkflowTaskEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowStepSetting" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "flowCode" TEXT NOT NULL,
    "stepKey" TEXT NOT NULL,
    "expectedHours" INTEGER NOT NULL,
    "updatedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "WorkflowStepSetting_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WorkflowCase_completedAt_cancelledAt_idx" ON "WorkflowCase"("completedAt", "cancelledAt");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowCase_flowCode_caseId_key" ON "WorkflowCase"("flowCode", "caseId");

-- CreateIndex
CREATE INDEX "WorkflowTask_departmentKey_status_expectedAt_idx" ON "WorkflowTask"("departmentKey", "status", "expectedAt");

-- CreateIndex
CREATE INDEX "WorkflowTask_status_doneAt_idx" ON "WorkflowTask"("status", "doneAt");

-- CreateIndex
CREATE INDEX "WorkflowTask_assigneeUserId_status_idx" ON "WorkflowTask"("assigneeUserId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowTask_flowCode_caseId_stepKey_key" ON "WorkflowTask"("flowCode", "caseId", "stepKey");

-- CreateIndex
CREATE INDEX "WorkflowTaskEvent_taskId_at_idx" ON "WorkflowTaskEvent"("taskId", "at");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowStepSetting_flowCode_stepKey_key" ON "WorkflowStepSetting"("flowCode", "stepKey");

-- AddForeignKey
ALTER TABLE "WorkflowTask" ADD CONSTRAINT "WorkflowTask_workflowCaseId_fkey" FOREIGN KEY ("workflowCaseId") REFERENCES "WorkflowCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkflowTaskEvent" ADD CONSTRAINT "WorkflowTaskEvent_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "WorkflowTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;

