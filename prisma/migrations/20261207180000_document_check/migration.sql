-- Theo dõi chứng từ: bộ chứng từ tháng của khách, từng tờ và lịch sử in / gửi / nhận.
-- CreateEnum
CREATE TYPE "public"."DocumentCheckKind" AS ENUM ('LOT_ORDER', 'RETAIL_ORDER', 'DELIVERY_STATEMENT');

-- CreateTable
CREATE TABLE "public"."DocumentCheckSet" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "customerPartyId" UUID NOT NULL,
    "month" DATE NOT NULL,
    "lotTotal" INTEGER NOT NULL DEFAULT 0,
    "lotDone" INTEGER NOT NULL DEFAULT 0,
    "retailTotal" INTEGER NOT NULL DEFAULT 0,
    "retailDone" INTEGER NOT NULL DEFAULT 0,
    "statementTotal" INTEGER NOT NULL DEFAULT 0,
    "statementDone" INTEGER NOT NULL DEFAULT 0,
    "staleCount" INTEGER NOT NULL DEFAULT 0,
    "autoStatus" VARCHAR(20) NOT NULL DEFAULT 'NONE',
    "accountantStatus" VARCHAR(20),
    "accountantNote" TEXT,
    "accountantById" UUID,
    "accountantAt" TIMESTAMPTZ(6),
    "mailedAt" DATE,
    "receivedAt" DATE,
    "note" TEXT,
    "legacy" JSONB,
    "refreshedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "DocumentCheckSet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."DocumentCheckItem" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "setId" UUID NOT NULL,
    "kind" "public"."DocumentCheckKind" NOT NULL,
    "sourceType" VARCHAR(80) NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "documentNo" TEXT NOT NULL,
    "documentDate" DATE NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "contentHash" CHAR(64) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "signHash" CHAR(64),
    "printCount" INTEGER NOT NULL DEFAULT 0,
    "printedVersion" INTEGER,
    "lastPrintedAt" TIMESTAMPTZ(6),
    "lastPrintedById" UUID,
    "mailedAt" DATE,
    "paperReceivedAt" DATE,
    "paperReceivedVersion" INTEGER,
    "paperReceivedById" UUID,
    "digitalState" VARCHAR(20),
    "digitalSellerId" UUID,
    "digitalCurrent" BOOLEAN NOT NULL DEFAULT false,
    "complete" BOOLEAN NOT NULL DEFAULT false,
    "completeChannel" VARCHAR(10),
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "DocumentCheckItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."DocumentCheckEvent" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "seq" SERIAL NOT NULL,
    "setId" UUID NOT NULL,
    "itemId" UUID,
    "type" VARCHAR(30) NOT NULL,
    "version" INTEGER,
    "printNo" INTEGER,
    "reason" VARCHAR(30),
    "note" TEXT,
    "internal" BOOLEAN NOT NULL DEFAULT false,
    "date" DATE,
    "userId" UUID,
    "meta" JSONB,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocumentCheckEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DocumentCheckSet_month_autoStatus_idx" ON "public"."DocumentCheckSet"("month", "autoStatus");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentCheckSet_customerPartyId_month_key" ON "public"."DocumentCheckSet"("customerPartyId", "month");

-- CreateIndex
CREATE INDEX "DocumentCheckItem_setId_idx" ON "public"."DocumentCheckItem"("setId");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentCheckItem_sourceType_sourceKey_key" ON "public"."DocumentCheckItem"("sourceType", "sourceKey");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentCheckEvent_seq_key" ON "public"."DocumentCheckEvent"("seq");

-- CreateIndex
CREATE INDEX "DocumentCheckEvent_itemId_at_idx" ON "public"."DocumentCheckEvent"("itemId", "at");

-- CreateIndex
CREATE INDEX "DocumentCheckEvent_setId_at_idx" ON "public"."DocumentCheckEvent"("setId", "at");

-- AddForeignKey
ALTER TABLE "public"."DocumentCheckSet" ADD CONSTRAINT "DocumentCheckSet_customerPartyId_fkey" FOREIGN KEY ("customerPartyId") REFERENCES "public"."Party"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DocumentCheckItem" ADD CONSTRAINT "DocumentCheckItem_setId_fkey" FOREIGN KEY ("setId") REFERENCES "public"."DocumentCheckSet"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DocumentCheckEvent" ADD CONSTRAINT "DocumentCheckEvent_setId_fkey" FOREIGN KEY ("setId") REFERENCES "public"."DocumentCheckSet"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."DocumentCheckEvent" ADD CONSTRAINT "DocumentCheckEvent_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "public"."DocumentCheckItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
