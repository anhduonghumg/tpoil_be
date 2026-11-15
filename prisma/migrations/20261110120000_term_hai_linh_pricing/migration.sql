-- Kiểu giá TERM (Chuẩn / Hải Linh), thông số phụ lục, số liệu tàu và hóa đơn NCC theo từng đợt.
-- CreateEnum
CREATE TYPE "public"."TermPricingMethod" AS ENUM ('STANDARD', 'HAI_LINH');

-- AlterTable
ALTER TABLE "public"."TermPurchaseProfile" ADD COLUMN     "cargoBillActualLiter" DECIMAL(24,3),
ADD COLUMN     "cargoBillBbl" DECIMAL(24,6),
ADD COLUMN     "cargoBillDate" DATE,
ADD COLUMN     "cargoBillV15Liter" DECIMAL(24,3),
ADD COLUMN     "cargoFxDate" DATE,
ADD COLUMN     "cargoFxRate" DECIMAL(18,4),
ADD COLUMN     "cargoMopsUsdPerBbl" DECIMAL(18,6),
ADD COLUMN     "cargoTankActualLiter" DECIMAL(24,3),
ADD COLUMN     "cargoTankV15Liter" DECIMAL(24,3),
ADD COLUMN     "cargoVesselName" TEXT,
ADD COLUMN     "priceOption" TEXT,
ADD COLUMN     "pricingMethod" "public"."TermPricingMethod" NOT NULL DEFAULT 'STANDARD',
ADD COLUMN     "pricingParams" JSONB,
ADD COLUMN     "provisionalDiscountVndPerLiter" DECIMAL(18,2),
ADD COLUMN     "retailPriceVndPerLiter" DECIMAL(18,2);

-- CreateTable
CREATE TABLE "public"."PurchaseTermSupplierInvoice" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "purchaseOrderId" UUID NOT NULL,
    "goodsReceiptId" UUID,
    "invoiceSymbol" TEXT,
    "invoiceNo" TEXT,
    "invoiceDate" DATE,
    "warehouseId" UUID,
    "qtyActual" DECIMAL(24,3) NOT NULL,
    "receivedV15" DECIMAL(24,3),
    "bnQtyActual" DECIMAL(24,3) NOT NULL DEFAULT 0,
    "stabilizationVndPerLiter" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "ethanolVndPerV15" DECIMAL(18,2),
    "provisionalAmountBeforeVat" DECIMAL(20,2),
    "provisionalVatAmount" DECIMAL(20,2),
    "officialAmountBeforeVat" DECIMAL(20,2),
    "officialVatAmount" DECIMAL(20,2),
    "officialUnitVndPerLiter" DECIMAL(18,6),
    "diffBeforeVat" DECIMAL(20,2),
    "officialRows" JSONB,
    "calculatedAt" TIMESTAMPTZ(6),
    "adjustmentInvoiceNo" TEXT,
    "adjustmentInvoiceDate" DATE,
    "note" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "PurchaseTermSupplierInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseTermSupplierInvoice_goodsReceiptId_key" ON "public"."PurchaseTermSupplierInvoice"("goodsReceiptId");

-- CreateIndex
CREATE INDEX "PurchaseTermSupplierInvoice_purchaseOrderId_idx" ON "public"."PurchaseTermSupplierInvoice"("purchaseOrderId");

-- AddForeignKey
ALTER TABLE "public"."PurchaseTermSupplierInvoice" ADD CONSTRAINT "PurchaseTermSupplierInvoice_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "public"."PurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."PurchaseTermSupplierInvoice" ADD CONSTRAINT "PurchaseTermSupplierInvoice_goodsReceiptId_fkey" FOREIGN KEY ("goodsReceiptId") REFERENCES "public"."GoodsReceipt"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."PurchaseTermSupplierInvoice" ADD CONSTRAINT "PurchaseTermSupplierInvoice_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "public"."Warehouse"("id") ON DELETE SET NULL ON UPDATE CASCADE;
