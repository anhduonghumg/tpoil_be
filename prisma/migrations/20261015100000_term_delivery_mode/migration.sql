-- Nơi giao nhận hàng TERM (nhà máy / kho): lưu có cấu trúc trên đơn đặt hàng và từng phiếu giao nhận,
-- thay vì chỉ có dòng chữ "Địa điểm giao hàng" in trên đơn.
CREATE TYPE "TermDeliveryMode" AS ENUM ('FACTORY', 'WAREHOUSE');

ALTER TABLE "PurchaseTermOrderDocument" ADD COLUMN "deliveryMode" "TermDeliveryMode";
ALTER TABLE "GoodsReceiptLine" ADD COLUMN "deliveryMode" "TermDeliveryMode";

-- Đơn đã in: chọn "Nhà máy" thì địa điểm in đúng chữ 'Nhà máy', còn lại là giao tại kho.
UPDATE "PurchaseTermOrderDocument"
SET "deliveryMode" = CASE WHEN "deliveryLocation" = 'Nhà máy' THEN 'FACTORY'::"TermDeliveryMode" ELSE 'WAREHOUSE'::"TermDeliveryMode" END;

-- Phiếu giao nhận TERM đã có: lấy theo đơn đặt hàng đang hiệu lực của hồ sơ.
UPDATE "GoodsReceiptLine" grl
SET "deliveryMode" = d."deliveryMode"
FROM "GoodsReceipt" gr
JOIN "PurchaseOrder" po ON po."id" = gr."purchaseOrderId" AND po."bizType" = 'TERM'
JOIN "PurchaseTermOrderDocument" d ON d."purchaseOrderId" = po."id" AND d."status" = 'ACTIVE'
WHERE grl."goodsReceiptId" = gr."id";
