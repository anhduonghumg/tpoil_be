-- Hồ sơ TERM đã lập đơn đặt hàng coi như đã chốt đơn (luồng không có bước duyệt riêng),
-- chuyển các hồ sơ còn kẹt ở DRAFT sang APPROVED để tạo được phiếu giao nhận.
UPDATE "PurchaseOrder" po
SET "status" = 'APPROVED'
WHERE po."bizType" = 'TERM'
  AND po."status" = 'DRAFT'
  AND EXISTS (
    SELECT 1
    FROM "PurchaseTermOrderDocument" d
    WHERE d."purchaseOrderId" = po."id"
      AND d."status" = 'ACTIVE'
  );
