-- Sửa lỗi: migration số dư đầu kỳ (20260825210000) thêm loại bút toán OPENING_BALANCE và cột
-- nguồn "openingBalanceBatchId" nhưng không cập nhật ràng buộc nguồn/loại của InventoryPosting,
-- nên mọi lần ghi sổ số dư đầu kỳ tồn kho đều bị CHECK từ chối. Giữ nguyên các luật cũ,
-- chỉ thêm nguồn và loại còn thiếu.
ALTER TABLE "public"."InventoryPosting" DROP CONSTRAINT "InventoryPosting_source_kind_check";
ALTER TABLE "public"."InventoryPosting"
    ADD CONSTRAINT "InventoryPosting_source_kind_check" CHECK (
        num_nonnulls(
            "reversalOfId", "goodsReceiptId", "movementDispatchId", "movementArrivalId",
            "ownershipTransferId", "stockAdjustmentId", "salesDeliveryId", "salesReturnId",
            "openingBalanceBatchId"
        ) = 1
        AND CASE "kind"
            WHEN 'RECEIPT' THEN "goodsReceiptId" IS NOT NULL
            WHEN 'MOVEMENT_DISPATCH' THEN "movementDispatchId" IS NOT NULL
            WHEN 'MOVEMENT_ARRIVAL' THEN "movementArrivalId" IS NOT NULL
            WHEN 'OWNERSHIP_TRANSFER' THEN "ownershipTransferId" IS NOT NULL
            WHEN 'ADJUSTMENT' THEN "stockAdjustmentId" IS NOT NULL
            WHEN 'SALES_ISSUE' THEN "salesDeliveryId" IS NOT NULL
            WHEN 'REVERSAL' THEN "reversalOfId" IS NOT NULL
            WHEN 'SALES_RETURN' THEN "salesReturnId" IS NOT NULL
            WHEN 'OPENING_BALANCE' THEN "openingBalanceBatchId" IS NOT NULL
            ELSE false
        END
    );
