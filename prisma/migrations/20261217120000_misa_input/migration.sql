BEGIN;
-- CreateTable
CREATE TABLE "public"."InputInvoiceConnection" (
    "id" UUID NOT NULL,
    "legalEntityId" UUID NOT NULL,
    "taxCode" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "secureToken" TEXT NOT NULL,
    "subscriber" TEXT NOT NULL,
    "org" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "lastSync" TIMESTAMP(3),
    "fromDate" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InputInvoiceConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."InputInvoiceRun" (
    "id" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "actor" TEXT,
    "state" TEXT NOT NULL DEFAULT 'QUEUED',
    "fromDate" TEXT NOT NULL,
    "toDate" TEXT NOT NULL,
    "byDate" BOOLEAN NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InputInvoiceRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."InputInvoice" (
    "id" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "externalId" TEXT NOT NULL,
    "invoiceNo" TEXT NOT NULL,
    "series" TEXT NOT NULL,
    "template" TEXT NOT NULL,
    "issued" DATE NOT NULL,
    "seller" TEXT NOT NULL,
    "sellerTax" TEXT NOT NULL,
    "buyerTax" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "net" DECIMAL(28,6) NOT NULL,
    "vat" DECIMAL(28,6) NOT NULL,
    "total" DECIMAL(28,6) NOT NULL,
    "status" TEXT NOT NULL,
    "hasXml" BOOLEAN NOT NULL,
    "hasPdf" BOOLEAN NOT NULL,
    "search" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InputInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InputInvoiceConnection_subscriber_org_key" ON "public"."InputInvoiceConnection"("subscriber", "org");

-- CreateIndex
CREATE INDEX "InputInvoiceRun_connectionId_createdAt_idx" ON "public"."InputInvoiceRun"("connectionId", "createdAt");

-- CreateIndex
CREATE INDEX "InputInvoice_connectionId_issued_idx" ON "public"."InputInvoice"("connectionId", "issued");

-- CreateIndex
CREATE INDEX "InputInvoice_connectionId_status_idx" ON "public"."InputInvoice"("connectionId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "InputInvoice_connectionId_externalId_key" ON "public"."InputInvoice"("connectionId", "externalId");

-- AddForeignKey
ALTER TABLE "public"."InputInvoiceConnection" ADD CONSTRAINT "InputInvoiceConnection_legalEntityId_fkey" FOREIGN KEY ("legalEntityId") REFERENCES "public"."LegalEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."InputInvoiceRun" ADD CONSTRAINT "InputInvoiceRun_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "public"."InputInvoiceConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."InputInvoice" ADD CONSTRAINT "InputInvoice_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "public"."InputInvoiceConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


CREATE UNIQUE INDEX "InputInvoiceRun_one_active" ON "InputInvoiceRun" ("connectionId") WHERE "state" IN ('QUEUED','RUNNING');
INSERT INTO "Permission" ("code","name","moduleId","updatedAt")
SELECT v.code,v.name,m.id,NOW() FROM "Module" m CROSS JOIN (VALUES
('purchases.input.view','Xem hóa đơn đầu vào mọi pháp nhân'),
('purchases.input.sync','Đồng bộ hóa đơn đầu vào mọi pháp nhân')
) v(code,name) WHERE m.code='purchases' ON CONFLICT ("code") DO NOTHING;

COMMIT;
