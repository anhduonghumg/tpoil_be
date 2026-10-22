CREATE TABLE "DailyStockReconciliation" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "warehouseId" UUID NOT NULL,
    "supplierId" UUID NOT NULL,
    "dateFrom" VARCHAR(10) NOT NULL,
    "dateTo" VARCHAR(10) NOT NULL,
    "mode" VARCHAR(10) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 1,
    "payload" JSONB NOT NULL,
    "createdById" UUID,
    "closedById" UUID,
    "closedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "DailyStockReconciliation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DailyStockReconciliation_warehouse_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DailyStockReconciliation_supplier_fkey" FOREIGN KEY ("supplierId") REFERENCES "Party"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "DailyStockReconciliation_scope_key" ON "DailyStockReconciliation"("warehouseId", "supplierId", "dateFrom", "dateTo", "mode");
CREATE INDEX "DailyStockReconciliation_warehouse_period_idx" ON "DailyStockReconciliation"("warehouseId", "dateFrom", "dateTo");
CREATE INDEX "DailyStockReconciliation_supplier_status_idx" ON "DailyStockReconciliation"("supplierId", "status");

CREATE TABLE "DailyStockReconciliationImport" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "sessionId" UUID NOT NULL,
    "fileName" TEXT NOT NULL,
    "checksum" VARCHAR(64) NOT NULL,
    "source" BYTEA NOT NULL,
    "options" JSONB NOT NULL,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DailyStockReconciliationImport_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DailyStockReconciliationImport_session_fkey" FOREIGN KEY ("sessionId") REFERENCES "DailyStockReconciliation"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "DailyStockReconciliationImport_scope_checksum_key" ON "DailyStockReconciliationImport"("sessionId", "checksum");
