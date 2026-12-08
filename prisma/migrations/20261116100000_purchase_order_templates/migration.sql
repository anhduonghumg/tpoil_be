-- Mẫu đơn đặt hàng theo NCC + nội dung đơn đã điền theo mẫu.
CREATE TABLE IF NOT EXISTS "PurchaseOrderTemplate" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "supplierPartyId" UUID,
    "name" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'ALL',
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "title" TEXT NOT NULL,
    "bases" JSONB NOT NULL DEFAULT '[]',
    "intro" TEXT,
    "columns" JSONB NOT NULL DEFAULT '[]',
    "clauses" JSONB NOT NULL DEFAULT '[]',
    "signLeft" TEXT NOT NULL,
    "signRight" TEXT NOT NULL DEFAULT 'CÔNG TY THIÊN PHÚC',
    "sourceSheet" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PurchaseOrderTemplate_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "PurchaseOrderTemplate_supplierPartyId_scope_idx" ON "PurchaseOrderTemplate"("supplierPartyId", "scope");
DO $$ BEGIN
    ALTER TABLE "PurchaseOrderTemplate" ADD CONSTRAINT "PurchaseOrderTemplate_supplierPartyId_fkey" FOREIGN KEY ("supplierPartyId") REFERENCES "Party"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "PurchaseTermOrderDocument" ADD COLUMN IF NOT EXISTS "content" JSONB;
