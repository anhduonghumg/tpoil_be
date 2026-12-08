-- Bảo hiểm hàng hóa theo chuyến: thêm thuế GTGT (phí bảo hiểm là số chưa thuế).
ALTER TABLE "ShipCharterInsurance" ADD COLUMN IF NOT EXISTS "vatRate" DECIMAL(7,4);
ALTER TABLE "ShipCharterInsurance" ADD COLUMN IF NOT EXISTS "vatAmount" DECIMAL(18,2) NOT NULL DEFAULT 0;
