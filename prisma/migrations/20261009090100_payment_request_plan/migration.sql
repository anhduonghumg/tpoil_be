-- Kế hoạch thanh toán cho đề nghị thanh toán đơn TE/TM: ngân hàng chia đợt, giám đốc duyệt
-- đề nghị và kế hoạch cùng lúc, mỗi lần chi gắn với một đợt.
CREATE TYPE "PaymentPlanStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED');
CREATE TYPE "PaymentPlanMethod" AS ENUM ('TRANSFER', 'DISBURSEMENT');
CREATE TYPE "PaymentPlanLineStatus" AS ENUM ('PLANNED', 'PARTIALLY_PAID', 'PAID');

CREATE TABLE "PaymentRequestPlan" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "paymentRequestId" UUID NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "status" "PaymentPlanStatus" NOT NULL DEFAULT 'DRAFT',
  "note" TEXT,
  "createdById" UUID,
  "submittedById" UUID,
  "submittedAt" TIMESTAMP(3),
  "decidedById" UUID,
  "decidedAt" TIMESTAMP(3),
  "decisionNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PaymentRequestPlan_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PaymentRequestPlan_paymentRequestId_key" ON "PaymentRequestPlan"("paymentRequestId");
CREATE INDEX "PaymentRequestPlan_status_idx" ON "PaymentRequestPlan"("status");

ALTER TABLE "PaymentRequestPlan"
  ADD CONSTRAINT "PaymentRequestPlan_paymentRequestId_fkey"
  FOREIGN KEY ("paymentRequestId") REFERENCES "PurchaseTermPaymentRequest"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "PaymentRequestPlanLine" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "planId" UUID NOT NULL,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "plannedDate" DATE NOT NULL,
  "amountVnd" DECIMAL(18,2) NOT NULL,
  "method" "PaymentPlanMethod" NOT NULL DEFAULT 'TRANSFER',
  "bankAccountId" UUID NOT NULL,
  "lenderBankName" TEXT,
  "creditFacilityRef" TEXT,
  "status" "PaymentPlanLineStatus" NOT NULL DEFAULT 'PLANNED',
  "note" TEXT,
  "disbursementTransactionId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PaymentRequestPlanLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentRequestPlanLine_amount_positive" CHECK ("amountVnd" > 0)
);

CREATE INDEX "PaymentRequestPlanLine_planId_sortOrder_idx" ON "PaymentRequestPlanLine"("planId", "sortOrder");
CREATE INDEX "PaymentRequestPlanLine_bankAccountId_plannedDate_idx" ON "PaymentRequestPlanLine"("bankAccountId", "plannedDate");
CREATE INDEX "PaymentRequestPlanLine_disbursementTransactionId_idx" ON "PaymentRequestPlanLine"("disbursementTransactionId");

ALTER TABLE "PaymentRequestPlanLine"
  ADD CONSTRAINT "PaymentRequestPlanLine_planId_fkey"
  FOREIGN KEY ("planId") REFERENCES "PaymentRequestPlan"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PaymentRequestPlanLine"
  ADD CONSTRAINT "PaymentRequestPlanLine_bankAccountId_fkey"
  FOREIGN KEY ("bankAccountId") REFERENCES "BankAccount"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PaymentRequestPlanLine"
  ADD CONSTRAINT "PaymentRequestPlanLine_disbursementTransactionId_fkey"
  FOREIGN KEY ("disbursementTransactionId") REFERENCES "BankTransaction"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PaymentRequestPayment" ADD COLUMN "planLineId" UUID;
CREATE INDEX "PaymentRequestPayment_planLineId_idx" ON "PaymentRequestPayment"("planLineId");
ALTER TABLE "PaymentRequestPayment"
  ADD CONSTRAINT "PaymentRequestPayment_planLineId_fkey"
  FOREIGN KEY ("planLineId") REFERENCES "PaymentRequestPlanLine"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Đề nghị Mua TM đang chờ giám đốc duyệt hoặc đã duyệt nhưng ngân hàng chưa kiểm tra: quay về
-- bước ngân hàng lập kế hoạch, giám đốc sẽ duyệt đề nghị kèm kế hoạch. Đề nghị đã qua kiểm tra
-- (BANK_VERIFIED / PARTIALLY_PAID) giữ nguyên và chi tiếp không cần kế hoạch.
UPDATE "PurchaseTermPaymentRequest"
SET "status" = 'PENDING_BANK_PLAN'
WHERE "supplierInvoiceId" IS NOT NULL
  AND "status" IN ('PENDING_DIRECTOR_APPROVAL', 'SUBMITTED');
