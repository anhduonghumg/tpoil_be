-- Phân bổ lại hàng giữ: hàng của công ty đang giữ cho đơn A (đã duyệt, chưa xuất kho) được
-- chuyển sang giữ cho đơn B; đơn A chờ bù. Không có bút toán kho — đây là chứng từ theo dõi
-- lượng chờ bù và lãi/lỗ của lô bù.

CREATE TYPE "SalesHoldReallocationStatus" AS ENUM (
  'PLANNED', 'PENDING_BACKFILL', 'PARTIALLY_BACKFILLED', 'BACKFILLED', 'CANCELLED'
);

CREATE TABLE "SalesHoldReallocation" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "reallocationNo" TEXT NOT NULL,
  "status" "SalesHoldReallocationStatus" NOT NULL DEFAULT 'PLANNED',
  "donorSalesOrderId" UUID NOT NULL,
  "donorSalesOrderLineId" UUID NOT NULL,
  "recipientSalesOrderId" UUID NOT NULL,
  "recipientSalesOrderLineId" UUID NOT NULL,
  "plannedQty" DECIMAL(24,6) NOT NULL,
  "takenQty" DECIMAL(24,6) NOT NULL DEFAULT 0,
  "backfilledQty" DECIMAL(24,6) NOT NULL DEFAULT 0,
  "waivedQty" DECIMAL(24,6) NOT NULL DEFAULT 0,
  "note" TEXT,
  "createdById" UUID,
  "executedById" UUID,
  "executedAt" TIMESTAMPTZ(6),
  "closedAt" TIMESTAMPTZ(6),
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL,

  CONSTRAINT "SalesHoldReallocation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SalesHoldReallocation_donorSalesOrderId_fkey"
    FOREIGN KEY ("donorSalesOrderId") REFERENCES "SalesOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SalesHoldReallocation_donorSalesOrderLineId_fkey"
    FOREIGN KEY ("donorSalesOrderLineId") REFERENCES "SalesOrderLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SalesHoldReallocation_recipientSalesOrderId_fkey"
    FOREIGN KEY ("recipientSalesOrderId") REFERENCES "SalesOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "SalesHoldReallocation_recipientSalesOrderLineId_fkey"
    FOREIGN KEY ("recipientSalesOrderLineId") REFERENCES "SalesOrderLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SalesHoldReallocation_reallocationNo_key" ON "SalesHoldReallocation"("reallocationNo");
CREATE INDEX "SalesHoldReallocation_donorSalesOrderLineId_status_idx" ON "SalesHoldReallocation"("donorSalesOrderLineId", "status");
CREATE INDEX "SalesHoldReallocation_recipientSalesOrderLineId_status_idx" ON "SalesHoldReallocation"("recipientSalesOrderLineId", "status");
CREATE INDEX "SalesHoldReallocation_donorSalesOrderId_status_idx" ON "SalesHoldReallocation"("donorSalesOrderId", "status");
CREATE INDEX "SalesHoldReallocation_recipientSalesOrderId_status_idx" ON "SalesHoldReallocation"("recipientSalesOrderId", "status");
CREATE INDEX "SalesHoldReallocation_status_createdAt_idx" ON "SalesHoldReallocation"("status", "createdAt");

CREATE TABLE "SalesHoldReallocationLine" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "reallocationId" UUID NOT NULL,
  "lineNo" INTEGER NOT NULL,
  "warehouseId" UUID NOT NULL,
  "ownerPartyId" UUID NOT NULL,
  "inventoryLotId" UUID NOT NULL,
  "actualQty" DECIMAL(24,6) NOT NULL,
  "v15Qty" DECIMAL(24,6),
  "unitCost" DECIMAL(24,8) NOT NULL,
  "costIsProvisional" BOOLEAN NOT NULL DEFAULT false,

  CONSTRAINT "SalesHoldReallocationLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SalesHoldReallocationLine_reallocationId_fkey"
    FOREIGN KEY ("reallocationId") REFERENCES "SalesHoldReallocation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "SalesHoldReallocationLine_inventoryLotId_fkey"
    FOREIGN KEY ("inventoryLotId") REFERENCES "InventoryLot"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SalesHoldReallocationLine_reallocationId_lineNo_key" ON "SalesHoldReallocationLine"("reallocationId", "lineNo");
CREATE INDEX "SalesHoldReallocationLine_inventoryLotId_idx" ON "SalesHoldReallocationLine"("inventoryLotId");

CREATE TABLE "SalesHoldReallocationBackfill" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "reallocationId" UUID NOT NULL,
  "warehouseId" UUID NOT NULL,
  "ownerPartyId" UUID NOT NULL,
  "inventoryLotId" UUID NOT NULL,
  "actualQty" DECIMAL(24,6) NOT NULL,
  "unitCost" DECIMAL(24,8) NOT NULL,
  "costIsProvisional" BOOLEAN NOT NULL DEFAULT false,
  "reservationLineId" UUID,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "SalesHoldReallocationBackfill_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SalesHoldReallocationBackfill_reallocationId_fkey"
    FOREIGN KEY ("reallocationId") REFERENCES "SalesHoldReallocation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "SalesHoldReallocationBackfill_inventoryLotId_fkey"
    FOREIGN KEY ("inventoryLotId") REFERENCES "InventoryLot"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "SalesHoldReallocationBackfill_reallocationId_idx" ON "SalesHoldReallocationBackfill"("reallocationId");
CREATE INDEX "SalesHoldReallocationBackfill_inventoryLotId_idx" ON "SalesHoldReallocationBackfill"("inventoryLotId");
