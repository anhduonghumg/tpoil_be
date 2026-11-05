-- Phiếu TERM đã nhập kho trước khi có bước chọn trạng thái vẫn còn treo "chờ hóa đơn NCC".
-- TERM không chờ hóa đơn NCC nữa: đánh dấu là "chờ mở xuất" để quản lý kho thấy nút Mở xuất.
UPDATE "GoodsReceipt" gr
SET "issueHeld" = true
FROM "PurchaseOrder" po
WHERE po."id" = gr."purchaseOrderId"
  AND po."bizType" = 'TERM'
  AND gr."status" = 'CONFIRMED'
  AND gr."stockPostedAt" IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM "GoodsReceiptLine" line
    JOIN "InventoryPendingRelease" pending ON pending."goodsReceiptLineId" = line."id"
    WHERE line."goodsReceiptId" = gr."id"
      AND pending."status" IN ('ACTIVE', 'PARTIALLY_RELEASED')
      AND pending."activeActualQty" > 0
  );
