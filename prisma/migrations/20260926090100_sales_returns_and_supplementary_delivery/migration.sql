-- Điều chỉnh đơn bán SAU khi hàng đã xuất:
--   * tăng lượng  → lệnh xuất bổ sung (SalesDelivery.salesOrderAdjustmentId)
--   * giảm lượng  → phiếu nhập hàng bán bị trả lại (SalesReturn), nhập lại đúng lô đã xuất

-- ---------------------------------------------------------------- Phiếu điều chỉnh
ALTER TABLE "SalesOrderAdjustment"
  ADD COLUMN "warehouseCorrectedAt" TIMESTAMPTZ(6),
  ADD COLUMN "supplementaryVehiclePlate" TEXT,
  ADD COLUMN "supplementaryDriverName" TEXT;

-- ---------------------------------------------------------------- Lệnh xuất bổ sung
ALTER TABLE "SalesDelivery" ADD COLUMN "salesOrderAdjustmentId" UUID;
ALTER TABLE "SalesDelivery"
  ADD CONSTRAINT "SalesDelivery_salesOrderAdjustmentId_fkey"
    FOREIGN KEY ("salesOrderAdjustmentId") REFERENCES "SalesOrderAdjustment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "SalesDelivery_salesOrderAdjustmentId_idx" ON "SalesDelivery"("salesOrderAdjustmentId");

-- ---------------------------------------------------------------- Phiếu nhập trả
CREATE TYPE "SalesReturnStatus" AS ENUM ('PENDING', 'POSTED', 'CANCELLED');

CREATE TABLE "SalesReturn" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "returnNo" TEXT NOT NULL,
  "salesOrderId" UUID NOT NULL,
  "salesOrderAdjustmentId" UUID,
  "salesDeliveryId" UUID NOT NULL,
  "warehouseId" UUID NOT NULL,
  "status" "SalesReturnStatus" NOT NULL DEFAULT 'PENDING',
  "reason" TEXT NOT NULL,
  "note" TEXT,
  "receiptDocNo" TEXT,
  "receivedAt" TIMESTAMPTZ(6),
  "confirmedById" UUID,
  "confirmedAt" TIMESTAMPTZ(6),
  "cancelledById" UUID,
  "cancelledAt" TIMESTAMPTZ(6),
  "cancelReason" TEXT,
  "createdById" UUID,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL,

  CONSTRAINT "SalesReturn_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SalesReturn_salesOrderId_fkey"
    FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SalesReturn_salesOrderAdjustmentId_fkey"
    FOREIGN KEY ("salesOrderAdjustmentId") REFERENCES "SalesOrderAdjustment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SalesReturn_salesDeliveryId_fkey"
    FOREIGN KEY ("salesDeliveryId") REFERENCES "SalesDelivery"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SalesReturn_warehouseId_fkey"
    FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SalesReturn_returnNo_key" ON "SalesReturn"("returnNo");
CREATE INDEX "SalesReturn_salesOrderId_status_idx" ON "SalesReturn"("salesOrderId", "status");
CREATE INDEX "SalesReturn_warehouseId_status_createdAt_idx" ON "SalesReturn"("warehouseId", "status", "createdAt");
CREATE INDEX "SalesReturn_salesDeliveryId_idx" ON "SalesReturn"("salesDeliveryId");
CREATE INDEX "SalesReturn_salesOrderAdjustmentId_idx" ON "SalesReturn"("salesOrderAdjustmentId");

CREATE TABLE "SalesReturnLine" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "salesReturnId" UUID NOT NULL,
  "lineNo" INTEGER NOT NULL,
  "salesOrderLineId" UUID NOT NULL,
  "salesDeliveryLineId" UUID NOT NULL,
  "requestedActualQty" DECIMAL(24,6) NOT NULL,
  "actualQty" DECIMAL(24,6),
  "v15Qty" DECIMAL(24,6),
  "temperatureC" DECIMAL(8,3),

  CONSTRAINT "SalesReturnLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SalesReturnLine_salesReturnId_fkey"
    FOREIGN KEY ("salesReturnId") REFERENCES "SalesReturn"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "SalesReturnLine_salesOrderLineId_fkey"
    FOREIGN KEY ("salesOrderLineId") REFERENCES "SalesOrderLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SalesReturnLine_salesDeliveryLineId_fkey"
    FOREIGN KEY ("salesDeliveryLineId") REFERENCES "SalesDeliveryLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SalesReturnLine_qty_check" CHECK (
    "requestedActualQty" > 0 AND ("actualQty" IS NULL OR "actualQty" >= 0)
  )
);
CREATE UNIQUE INDEX "SalesReturnLine_salesReturnId_lineNo_key" ON "SalesReturnLine"("salesReturnId", "lineNo");
CREATE INDEX "SalesReturnLine_salesDeliveryLineId_idx" ON "SalesReturnLine"("salesDeliveryLineId");
CREATE INDEX "SalesReturnLine_salesOrderLineId_idx" ON "SalesReturnLine"("salesOrderLineId");

CREATE TABLE "SalesReturnLotAllocation" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "salesReturnLineId" UUID NOT NULL,
  "inventoryLotId" UUID NOT NULL,
  "ownerPartyId" UUID NOT NULL,
  "actualQty" DECIMAL(24,6) NOT NULL,
  "v15Qty" DECIMAL(24,6),

  CONSTRAINT "SalesReturnLotAllocation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SalesReturnLotAllocation_salesReturnLineId_fkey"
    FOREIGN KEY ("salesReturnLineId") REFERENCES "SalesReturnLine"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "SalesReturnLotAllocation_inventoryLotId_fkey"
    FOREIGN KEY ("inventoryLotId") REFERENCES "InventoryLot"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SalesReturnLotAllocation_qty_check" CHECK ("actualQty" > 0)
);
CREATE UNIQUE INDEX "SalesReturnLotAllocation_salesReturnLineId_inventoryLotId_key"
  ON "SalesReturnLotAllocation"("salesReturnLineId", "inventoryLotId");
CREATE INDEX "SalesReturnLotAllocation_inventoryLotId_idx" ON "SalesReturnLotAllocation"("inventoryLotId");

-- ---------------------------------------------------------------- Bút toán kho của phiếu trả
ALTER TABLE "InventoryPosting" ADD COLUMN "salesReturnId" UUID;
ALTER TABLE "InventoryPosting"
  ADD CONSTRAINT "InventoryPosting_salesReturnId_fkey"
    FOREIGN KEY ("salesReturnId") REFERENCES "SalesReturn"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "InventoryPosting_salesReturnId_key" ON "InventoryPosting"("salesReturnId");

-- Mỗi bút toán gắn đúng một chứng từ nguồn, và loại bút toán khớp với nguồn đó.
ALTER TABLE "public"."InventoryPosting" DROP CONSTRAINT "InventoryPosting_source_kind_check";
ALTER TABLE "public"."InventoryPosting"
    ADD CONSTRAINT "InventoryPosting_source_kind_check" CHECK (
        num_nonnulls(
            "reversalOfId", "goodsReceiptId", "movementDispatchId", "movementArrivalId",
            "ownershipTransferId", "stockAdjustmentId", "salesDeliveryId", "salesReturnId"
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
            ELSE false
        END
    );
