-- Phần của dòng sao kê tách ra làm phí ngân hàng / chênh lệch khi khớp tiền ra với hồ sơ chi.
CREATE TABLE "BankTransactionAdjustment" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "bankTransactionId" UUID NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'BANK_FEE',
    "amountVnd" DECIMAL(18,2) NOT NULL,
    "reason" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversedAt" TIMESTAMP(3),
    "reversedById" UUID,
    "reversalReason" TEXT,
    CONSTRAINT "BankTransactionAdjustment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BankTransactionAdjustment_bankTransactionId_fkey" FOREIGN KEY ("bankTransactionId") REFERENCES "BankTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "BankTransactionAdjustment_amount_check" CHECK ("amountVnd" > 0)
);
CREATE INDEX "BankTransactionAdjustment_bankTransactionId_reversedAt_idx" ON "BankTransactionAdjustment"("bankTransactionId", "reversedAt");
