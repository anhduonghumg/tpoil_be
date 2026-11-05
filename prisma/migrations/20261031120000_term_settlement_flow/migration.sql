-- Quyết toán TERM: số biên bản, số liệu lúc chốt, đề nghị trả thêm, dòng sao kê NCC hoàn.
ALTER TABLE "PurchaseTermSettlementAdjustment"
  ADD COLUMN "documentNo" TEXT,
  ADD COLUMN "settlementDate" DATE,
  ADD COLUMN "finalAmountVnd" DECIMAL(18,2),
  ADD COLUMN "paidAmountVnd" DECIMAL(18,2),
  ADD COLUMN "confirmedAt" TIMESTAMP(3),
  ADD COLUMN "confirmedById" UUID,
  ADD COLUMN "paymentRequestId" UUID,
  ADD COLUMN "bankTransactionId" UUID,
  ADD COLUMN "receivedAmountVnd" DECIMAL(18,2),
  ADD COLUMN "receivedAt" DATE,
  ADD COLUMN "receivedNote" TEXT;

CREATE INDEX "PurchaseTermSettlementAdjustment_paymentRequestId_idx" ON "PurchaseTermSettlementAdjustment"("paymentRequestId");
CREATE INDEX "PurchaseTermSettlementAdjustment_bankTransactionId_idx" ON "PurchaseTermSettlementAdjustment"("bankTransactionId");

ALTER TABLE "PurchaseTermSettlementAdjustment" ADD CONSTRAINT "PurchaseTermSettlementAdjustment_paymentRequestId_fkey"
  FOREIGN KEY ("paymentRequestId") REFERENCES "PurchaseTermPaymentRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PurchaseTermSettlementAdjustment" ADD CONSTRAINT "PurchaseTermSettlementAdjustment_bankTransactionId_fkey"
  FOREIGN KEY ("bankTransactionId") REFERENCES "BankTransaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Phiếu hoàn đã xác nhận trước đây được coi là đã nhận tiền.
UPDATE "PurchaseTermSettlementAdjustment"
SET "receivedAmountVnd" = "amountVnd", "receivedAt" = "updatedAt"::date, "confirmedAt" = "updatedAt"
WHERE "status" = 'CONFIRMED' AND "adjustmentType" = 'REFUND';
