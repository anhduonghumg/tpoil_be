-- Bảng giá TERM: lưu VAT và tổng sau VAT (trước đây ô tổng tiền lưu số trước VAT), cho nhập tay
-- giá trị thanh toán theo đơn hàng.
ALTER TABLE "PurchasePricingStage"
  ADD COLUMN "vatRate" DECIMAL(7,4),
  ADD COLUMN "contractPaymentAmountInputVnd" DECIMAL(18,2);

-- Thuế suất theo dòng đơn mua (mặc định 8%) cho các bảng đã lập.
UPDATE "PurchasePricingStage" s
SET "vatRate" = COALESCE((
  SELECT l."taxRate" FROM "PurchasePricingRun" r
  JOIN "PurchaseOrderLine" l ON l."purchaseOrderId" = r."purchaseOrderId"
  WHERE r."id" = s."runId" AND l."taxRate" IS NOT NULL
  ORDER BY l."lineNo" LIMIT 1
), 8)
WHERE s."stageType" IN ('ESTIMATE', 'BILL_NORMALIZE', 'FINAL');

-- Tính lại tổng: trước VAT giữ nguyên (thành tiền tạm tính), VAT, tổng sau VAT, giá trị thanh toán
-- theo đơn hàng (đệm LC chỉ trên tiền hàng sau VAT) và thu bảo lãnh.
UPDATE "PurchasePricingStage" s
SET "amountVndBeforeTax" = s."temporaryAmountVnd",
    "vatAmountVnd" = ROUND(s."temporaryAmountVnd" * s."vatRate" / 100, 2),
    "totalAmountVnd" = ROUND(s."temporaryAmountVnd" * (1 + s."vatRate" / 100), 2),
    "contractPaymentAmountVnd" = ROUND(
      s."temporaryAmountVnd" * (1 + s."vatRate" / 100)
      + COALESCE(s."paymentAmountUsd", 0) * COALESCE(s."fxRate", 0) * (1 + s."vatRate" / 100)
        * (COALESCE(s."contractPaymentRate", 100) - 100) / 100, 2)
WHERE s."stageType" IN ('ESTIMATE', 'BILL_NORMALIZE', 'FINAL') AND s."temporaryAmountVnd" IS NOT NULL;

UPDATE "PurchasePricingStage" s
SET "bankGuaranteeFeeVnd" = ROUND(s."contractPaymentAmountVnd" * COALESCE(s."bankGuaranteeRate", 0) / 100, 2)
WHERE s."stageType" IN ('ESTIMATE', 'BILL_NORMALIZE', 'FINAL') AND s."contractPaymentAmountVnd" IS NOT NULL;

-- Đơn đặt hàng sinh từ bảng tạm đã lưu tổng = số trước VAT: cộng VAT cho đúng (đơn giá in là
-- "đã bao gồm thuế GTGT").
UPDATE "PurchaseTermOrderDocumentLine" l
SET "unitPriceVndPerLiter" = ROUND(l."unitPriceVndPerLiter" * (1 + d."vatRate" / 100), 6),
    "amountVnd" = ROUND(l."amountVnd" * (1 + d."vatRate" / 100), 2)
FROM "PurchaseTermOrderDocument" d
WHERE l."documentId" = d."id"
  AND d."sourceType" = 'ESTIMATE_PRICING' AND d."vatRate" > 0 AND d."totalAmountVnd" = d."amountVnd";

UPDATE "PurchaseTermOrderDocument" d
SET "unitPriceVndPerLiter" = ROUND(d."unitPriceVndPerLiter" * (1 + d."vatRate" / 100), 6),
    "totalAmountVnd" = ROUND(d."amountVnd" * (1 + d."vatRate" / 100), 2)
WHERE d."sourceType" = 'ESTIMATE_PRICING' AND d."vatRate" > 0 AND d."totalAmountVnd" = d."amountVnd";
