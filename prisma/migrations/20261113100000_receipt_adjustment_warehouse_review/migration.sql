CREATE TYPE "ReceiptAdjustmentStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'SUPERSEDED');

CREATE TABLE "ReceiptAdjustmentRequest" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "goodsReceiptId" UUID NOT NULL,
    "status" "ReceiptAdjustmentStatus" NOT NULL DEFAULT 'PENDING',
    "receiptVersion" INTEGER NOT NULL,
    "beforeSnapshot" JSONB NOT NULL,
    "proposedSnapshot" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "requestedById" UUID NOT NULL,
    "reviewedById" UUID,
    "reviewNote" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMPTZ(6),
    CONSTRAINT "ReceiptAdjustmentRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReceiptAdjustmentRequest_receipt_fkey" FOREIGN KEY ("goodsReceiptId") REFERENCES "GoodsReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ReceiptAdjustmentRequest_reason_check" CHECK (length(trim("reason")) > 0)
);
CREATE INDEX "ReceiptAdjustmentRequest_goodsReceiptId_createdAt_idx" ON "ReceiptAdjustmentRequest"("goodsReceiptId", "createdAt");
CREATE INDEX "ReceiptAdjustmentRequest_status_createdAt_idx" ON "ReceiptAdjustmentRequest"("status", "createdAt");
CREATE UNIQUE INDEX "ReceiptAdjustmentRequest_one_pending" ON "ReceiptAdjustmentRequest"("goodsReceiptId") WHERE "status" = 'PENDING';
