-- Loại thuế GTGT theo đúng nhãn MISA meInvoice (tài liệu 12/2026): ngoài thuế suất % còn
-- KCT, KKKNT, KTPVDC, KTGTT — đều tiền thuế 0 nhưng là các nghiệp vụ khác nhau trên hóa đơn.
CREATE TYPE "VatRateKind" AS ENUM ('RATE', 'KCT', 'KKKNT', 'KTPVDC', 'KTGTT');

ALTER TABLE "VatRate" ADD COLUMN "kind" "VatRateKind" NOT NULL DEFAULT 'RATE';

-- Mức "không chịu thuế" hiện có là KCT.
UPDATE "VatRate" SET "kind" = 'KCT', "rate" = 0 WHERE "isExempt" = true;

-- Bổ sung các loại còn thiếu so với danh sách MISA (tên đã có thì giữ nguyên).
INSERT INTO "VatRate" ("name", "rate", "kind", "isExempt", "isActive", "isDefault", "sortOrder", "updatedAt")
VALUES
    ('KCT',    0, 'KCT',    true, true, false, 50, CURRENT_TIMESTAMP),
    ('KKKNT',  0, 'KKKNT',  true, true, false, 60, CURRENT_TIMESTAMP),
    ('KTPVDC', 0, 'KTPVDC', true, true, false, 70, CURRENT_TIMESTAMP),
    ('KTGTT',  0, 'KTGTT',  true, true, false, 80, CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO NOTHING;

-- Các mức chuẩn 0/5/8/10% (tên đã có thì giữ nguyên).
INSERT INTO "VatRate" ("name", "rate", "kind", "isExempt", "isActive", "isDefault", "sortOrder", "updatedAt")
VALUES
    ('0%',  0,  'RATE', false, true, false, 10, CURRENT_TIMESTAMP),
    ('5%',  5,  'RATE', false, true, false, 20, CURRENT_TIMESTAMP),
    ('8%',  8,  'RATE', false, true, false, 30, CURRENT_TIMESTAMP),
    ('10%', 10, 'RATE', false, true, false, 40, CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO NOTHING;

-- Loại và cờ miễn thuế luôn đi cùng nhau.
ALTER TABLE "VatRate" ADD CONSTRAINT "VatRate_kind_exempt_check"
    CHECK (("kind" = 'RATE') = ("isExempt" = false));
