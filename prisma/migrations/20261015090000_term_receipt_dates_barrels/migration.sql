-- Phiếu giao nhận TERM: ngày bill, ngày lên bồn và số thùng nhận tại nhà máy.
ALTER TABLE "GoodsReceiptLine"
  ADD COLUMN "billDate" DATE,
  ADD COLUMN "tankDate" DATE,
  ADD COLUMN "factoryBarrelQty" DECIMAL(24,6);
