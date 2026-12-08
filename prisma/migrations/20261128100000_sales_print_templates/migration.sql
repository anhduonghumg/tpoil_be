-- Mẫu in chứng từ bán hàng (2026-11-28): câu chữ người dùng sửa được, mẫu chung hoặc riêng theo khách.
CREATE TABLE "SalesPrintTemplate" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "kind" TEXT NOT NULL,
    "customerPartyId" UUID,
    "name" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT true,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "title" TEXT NOT NULL,
    "subtitle" TEXT,
    "bases" JSONB NOT NULL DEFAULT '[]',
    "intro" JSONB NOT NULL DEFAULT '[]',
    "clauses" JSONB NOT NULL DEFAULT '[]',
    "signLeft" TEXT NOT NULL,
    "signRight" TEXT NOT NULL,
    "representativeSource" TEXT NOT NULL DEFAULT 'NONE',
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SalesPrintTemplate_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SalesPrintTemplate_kind_customerPartyId_idx" ON "SalesPrintTemplate"("kind", "customerPartyId");

ALTER TABLE "SalesPrintTemplate" ADD CONSTRAINT "SalesPrintTemplate_customerPartyId_fkey"
    FOREIGN KEY ("customerPartyId") REFERENCES "Party"("id") ON DELETE CASCADE ON UPDATE CASCADE;
