-- CreateTable
CREATE TABLE "public"."InputProductAlias" (
    "id" UUID NOT NULL,
    "legalEntityId" UUID NOT NULL,
    "sellerTax" TEXT NOT NULL,
    "itemName" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "productId" UUID NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InputProductAlias_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."InputInvoiceReview" (
    "id" UUID NOT NULL,
    "inputId" UUID NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "reviewed" BOOLEAN NOT NULL,
    "actor" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InputInvoiceReview_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InputProductAlias_legalEntityId_sellerTax_itemName_unit_key" ON "public"."InputProductAlias"("legalEntityId", "sellerTax", "itemName", "unit");

-- CreateIndex
CREATE INDEX "InputInvoiceReview_inputId_createdAt_idx" ON "public"."InputInvoiceReview"("inputId", "createdAt");

-- AddForeignKey
ALTER TABLE "public"."InputProductAlias" ADD CONSTRAINT "InputProductAlias_legalEntityId_fkey" FOREIGN KEY ("legalEntityId") REFERENCES "public"."LegalEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."InputProductAlias" ADD CONSTRAINT "InputProductAlias_productId_fkey" FOREIGN KEY ("productId") REFERENCES "public"."Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."InputInvoiceReview" ADD CONSTRAINT "InputInvoiceReview_inputId_fkey" FOREIGN KEY ("inputId") REFERENCES "public"."InputInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
