-- Tách "giao nhận xong" (TERM: status CONFIRMED) với "đã vào tồn" (kho xác nhận nhập).
ALTER TABLE "GoodsReceipt" ADD COLUMN "stockPostedAt" TIMESTAMPTZ(6);

-- Trước đây xác nhận phiếu là ghi tồn luôn: mọi phiếu đã xác nhận coi như đã vào tồn.
UPDATE "GoodsReceipt" SET "stockPostedAt" = COALESCE("updatedAt", now()) WHERE "status" = 'CONFIRMED';
