-- Phiếu giao nhận TERM: lưu thêm số lượng quy đổi 15°C cho bill, bồn kho và hao hụt bill về bồn.
ALTER TABLE "GoodsReceiptLine"
  ADD COLUMN "billQtyV15" DECIMAL(24,6),
  ADD COLUMN "tankQtyV15" DECIMAL(24,6),
  ADD COLUMN "billToTankLossQtyV15" DECIMAL(24,6);
