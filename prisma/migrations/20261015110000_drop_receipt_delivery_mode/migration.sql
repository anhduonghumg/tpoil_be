-- Bỏ nơi giao nhận khỏi phiếu giao nhận; chỉ giữ trên đơn đặt hàng TERM.
ALTER TABLE "GoodsReceiptLine" DROP COLUMN "deliveryMode";
