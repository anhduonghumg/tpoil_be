-- Row counters so the session list can show progress without loading the payload.
ALTER TABLE "DailyStockReconciliation"
    ADD COLUMN "totalRows" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "matchedRows" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "pendingRows" INTEGER NOT NULL DEFAULT 0;
