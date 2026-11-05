-- Bộ hồ sơ TERM: file đính kèm từng mục và theo dõi bản photo / bản gốc / đủ dấu 2 bên.
CREATE TABLE "PurchaseTermDossierItem" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "purchaseOrderId" UUID NOT NULL,
    "itemNo" INTEGER NOT NULL,
    "hasPhoto" BOOLEAN NOT NULL DEFAULT false,
    "hasOriginal" BOOLEAN NOT NULL DEFAULT false,
    "bothSigned" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PurchaseTermDossierItem_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PurchaseTermDossierFile" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "purchaseOrderId" UUID NOT NULL,
    "itemNo" INTEGER NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileUrl" TEXT NOT NULL,
    "fileChecksum" TEXT,
    "mimeType" TEXT,
    "sizeBytes" INTEGER,
    "note" TEXT,
    "uploadedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PurchaseTermDossierFile_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PurchaseTermDossierItem_purchaseOrderId_itemNo_key" ON "PurchaseTermDossierItem"("purchaseOrderId", "itemNo");
CREATE INDEX "PurchaseTermDossierFile_purchaseOrderId_itemNo_idx" ON "PurchaseTermDossierFile"("purchaseOrderId", "itemNo");

ALTER TABLE "PurchaseTermDossierItem" ADD CONSTRAINT "PurchaseTermDossierItem_purchaseOrderId_fkey"
    FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PurchaseTermDossierFile" ADD CONSTRAINT "PurchaseTermDossierFile_purchaseOrderId_fkey"
    FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
