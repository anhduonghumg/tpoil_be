-- Nháp tách riêng không nhận đơn lẻ tự nối vào trong ngày.
ALTER TABLE "SalesOrder"
  ADD COLUMN "keepSeparate" BOOLEAN NOT NULL DEFAULT false;
