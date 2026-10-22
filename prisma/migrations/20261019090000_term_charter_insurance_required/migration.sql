-- Hàng TERM đi tàu luôn mua bảo hiểm hàng hóa theo chuyến: bật cờ cho các lệnh thuê tàu sinh từ TERM còn đang chạy.
UPDATE "ShipCharterOrder"
SET "insuranceRequired" = true
WHERE "sourceType" = 'FROM_TERM'
  AND "insuranceRequired" = false
  AND "status" NOT IN ('COMPLETED', 'CANCELLED');
