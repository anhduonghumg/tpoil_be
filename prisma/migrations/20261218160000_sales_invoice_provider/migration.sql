ALTER TABLE "SalesInvoice"
  ADD COLUMN "misaEnvironment" "InvoiceEnvironment",
  ADD COLUMN "misaMock" BOOLEAN,
  ADD COLUMN "misaProviderKey" TEXT;
