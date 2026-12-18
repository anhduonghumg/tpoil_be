BEGIN;
ALTER TABLE "InputInvoiceConnection"
  ADD COLUMN "environment" "InvoiceEnvironment" NOT NULL DEFAULT 'PRODUCTION',
  ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "InputInvoiceConnection"
  ALTER COLUMN "environment" DROP DEFAULT,
  ALTER COLUMN "active" SET DEFAULT false;
DROP INDEX "InputInvoiceConnection_subscriber_org_key";
CREATE UNIQUE INDEX "InputInvoiceConnection_environment_subscriber_org_key"
  ON "InputInvoiceConnection"("environment","subscriber","org");
CREATE INDEX "InputInvoiceConnection_legalEntityId_active_idx"
  ON "InputInvoiceConnection"("legalEntityId","active");
ALTER TABLE "InputInvoiceConnection" ADD CONSTRAINT "input_auto_production"
  CHECK (NOT "automatic" OR ("active" AND "environment" = 'PRODUCTION'));
COMMIT;
