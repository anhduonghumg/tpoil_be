-- Mỗi đợt trong kế hoạch thanh toán có ngân hàng người nhận riêng (một đề nghị có thể trả về
-- nhiều tài khoản của nhà cung cấp).
ALTER TABLE "PaymentRequestPlanLine"
  ADD COLUMN "beneficiaryBankAccountId" UUID,
  ADD COLUMN "beneficiaryBankName" TEXT,
  ADD COLUMN "beneficiaryAccountNo" TEXT,
  ADD COLUMN "beneficiaryAccountName" TEXT;

CREATE INDEX "PaymentRequestPlanLine_beneficiaryBankAccountId_idx" ON "PaymentRequestPlanLine"("beneficiaryBankAccountId");

ALTER TABLE "PaymentRequestPlanLine"
  ADD CONSTRAINT "PaymentRequestPlanLine_beneficiaryBankAccountId_fkey"
  FOREIGN KEY ("beneficiaryBankAccountId") REFERENCES "PartyBankAccount"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
