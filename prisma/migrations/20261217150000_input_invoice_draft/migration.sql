-- CreateTable
CREATE TABLE "public"."InputInvoiceDraft" (
    "inputId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "supplierInvoiceId" UUID,
    "identityKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InputInvoiceDraft_pkey" PRIMARY KEY ("inputId")
);

-- CreateIndex
CREATE UNIQUE INDEX "InputInvoiceDraft_supplierInvoiceId_key" ON "public"."InputInvoiceDraft"("supplierInvoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "InputInvoiceDraft_identityKey_key" ON "public"."InputInvoiceDraft"("identityKey");

-- CreateIndex
CREATE INDEX "InputInvoiceDraft_orderId_idx" ON "public"."InputInvoiceDraft"("orderId");

-- AddForeignKey
ALTER TABLE "public"."InputInvoiceDraft" ADD CONSTRAINT "InputInvoiceDraft_inputId_fkey" FOREIGN KEY ("inputId") REFERENCES "public"."InputInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."InputInvoiceDraft" ADD CONSTRAINT "InputInvoiceDraft_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "public"."PurchaseOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."InputInvoiceDraft" ADD CONSTRAINT "InputInvoiceDraft_supplierInvoiceId_fkey" FOREIGN KEY ("supplierInvoiceId") REFERENCES "public"."SupplierInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;
