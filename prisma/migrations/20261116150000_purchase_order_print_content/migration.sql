-- Đơn mua thương mại: nội dung đơn đặt hàng in theo mẫu của NCC.
ALTER TABLE "PurchaseOrder" ADD COLUMN IF NOT EXISTS "printContent" JSONB;
