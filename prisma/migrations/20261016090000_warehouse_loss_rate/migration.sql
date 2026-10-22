-- Tỷ lệ hao hụt khi rút hàng theo kho và nhóm dầu/xăng (Bảng sếp: lượng bán tại kho = lên bồn x (1 - tỷ lệ)).
CREATE TYPE "FuelProductGroup" AS ENUM ('DIESEL', 'GASOLINE');

CREATE TABLE "WarehouseLossRate" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "warehouseId" UUID NOT NULL,
  "productGroup" "FuelProductGroup" NOT NULL,
  "withdrawLossRatePercent" DECIMAL(7,4) NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "WarehouseLossRate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WarehouseLossRate_warehouseId_productGroup_key" ON "WarehouseLossRate"("warehouseId", "productGroup");

ALTER TABLE "WarehouseLossRate"
  ADD CONSTRAINT "WarehouseLossRate_warehouseId_fkey"
  FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- Tỷ lệ dầu do phòng mua hàng cung cấp (16/10/2026): Nam Vinh 0,141%; Hải Linh, Hoàng Huy 0,115%.
INSERT INTO "WarehouseLossRate" ("warehouseId", "productGroup", "withdrawLossRatePercent", "updatedAt")
SELECT w."id", 'DIESEL'::"FuelProductGroup", r.rate, CURRENT_TIMESTAMP
FROM "Warehouse" w
JOIN (VALUES
  ('Nam Vinh', 0.141),
  ('Hải Linh HP', 0.115),
  ('Hải Linh BN', 0.115),
  ('Hoàng Huy', 0.115)
) AS r(name, rate) ON r.name = w."name"
ON CONFLICT ("warehouseId", "productGroup") DO NOTHING;
