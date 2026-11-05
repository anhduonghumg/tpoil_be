-- Mua hàng TERM yêu cầu kho nhập hàng (chỉ ghi thời điểm, thông báo đi qua outbox).
ALTER TABLE "GoodsReceipt" ADD COLUMN "stockInRequestedAt" TIMESTAMPTZ(6);
