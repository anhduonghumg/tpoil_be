-- Số dư đầu kỳ của tài khoản ngân hàng, nhập cùng đợt với tồn kho và công nợ. Là gốc để báo cáo
-- "Tiền tại ngân hàng" tính số dư hiện có của từng tài khoản.
CREATE TABLE "OpeningBalanceBankLine" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "batchId" UUID NOT NULL,
  "lineNo" INTEGER NOT NULL,
  "bankAccountId" UUID NOT NULL,
  "currency" CHAR(3) NOT NULL DEFAULT 'VND',
  "amount" DECIMAL(24,4) NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "OpeningBalanceBankLine_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OpeningBalanceBankLine_batchId_bankAccountId_key" ON "OpeningBalanceBankLine"("batchId", "bankAccountId");
CREATE INDEX "OpeningBalanceBankLine_bankAccountId_idx" ON "OpeningBalanceBankLine"("bankAccountId");

ALTER TABLE "OpeningBalanceBankLine"
  ADD CONSTRAINT "OpeningBalanceBankLine_batchId_fkey"
  FOREIGN KEY ("batchId") REFERENCES "OpeningBalanceBatch"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OpeningBalanceBankLine"
  ADD CONSTRAINT "OpeningBalanceBankLine_bankAccountId_fkey"
  FOREIGN KEY ("bankAccountId") REFERENCES "BankAccount"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
