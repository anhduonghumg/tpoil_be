-- Cột chữ ký số của công ty trên mẫu in bán hàng (cột còn lại là ô ký trống cho khách).
ALTER TABLE "SalesPrintTemplate" ADD COLUMN "companySignSide" VARCHAR(5) NOT NULL DEFAULT 'LEFT';
-- Biên bản đối chiếu công nợ mặc định để "ĐẠI DIỆN BÊN BÁN" ở cột phải.
UPDATE "SalesPrintTemplate" SET "companySignSide" = 'RIGHT' WHERE "kind" = 'DEBT_RECONCILIATION';
ALTER TABLE "SalesPrintTemplate" ADD CONSTRAINT "SalesPrintTemplate_companySignSide_check" CHECK ("companySignSide" IN ('LEFT', 'RIGHT'));
