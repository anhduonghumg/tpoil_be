-- Kiểu giá theo NCC: hồ sơ TERM của Công ty TNHH Hải Linh (MST 2600261303) tính kiểu Hải Linh.
UPDATE "public"."TermPurchaseProfile" tp
SET "pricingMethod" = 'HAI_LINH'
FROM "public"."PurchaseOrder" po
JOIN "public"."Party" p ON p."id" = po."supplierCustomerId"
WHERE tp."purchaseOrderId" = po."id"
  AND (regexp_replace(coalesce(p."taxCode", ''), '\D', '', 'g') = '2600261303' OR upper(trim(coalesce(p."code", ''))) = 'HAILINH');
