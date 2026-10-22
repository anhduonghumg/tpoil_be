-- Bảng kê thanh toán đơn TE gom theo từng đợt của kế hoạch thanh toán: một dòng bảng kê là một
-- đợt, một đề nghị có thể có nhiều dòng trong cùng bảng kê. Bảng kê cũ (planLineId NULL) giữ nguyên.
ALTER TABLE "TermPaymentBatchItem" ADD COLUMN "planLineId" UUID;

DROP INDEX "TermPaymentBatchItem_batchId_paymentRequestId_key";
CREATE INDEX "TermPaymentBatchItem_batchId_paymentRequestId_idx" ON "TermPaymentBatchItem"("batchId", "paymentRequestId");
CREATE UNIQUE INDEX "TermPaymentBatchItem_batchId_planLineId_key" ON "TermPaymentBatchItem"("batchId", "planLineId");
CREATE INDEX "TermPaymentBatchItem_planLineId_status_idx" ON "TermPaymentBatchItem"("planLineId", "status");

ALTER TABLE "TermPaymentBatchItem"
  ADD CONSTRAINT "TermPaymentBatchItem_planLineId_fkey"
  FOREIGN KEY ("planLineId") REFERENCES "PaymentRequestPlanLine"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Lệnh ghép sao kê gắn với đúng dòng bảng kê, để số đã ghép của đợt này không lẫn sang đợt khác.
ALTER TABLE "PurchaseTermBankInstruction" ADD COLUMN "batchItemId" UUID;
CREATE INDEX "PurchaseTermBankInstruction_batchItemId_idx" ON "PurchaseTermBankInstruction"("batchItemId");

ALTER TABLE "PurchaseTermBankInstruction"
  ADD CONSTRAINT "PurchaseTermBankInstruction_batchItemId_fkey"
  FOREIGN KEY ("batchItemId") REFERENCES "TermPaymentBatchItem"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
