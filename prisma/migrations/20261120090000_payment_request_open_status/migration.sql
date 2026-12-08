-- Kế hoạch thanh toán tách khỏi luồng chi (2026-11-20): đề nghị gửi là "chờ chi" ngay (trạng thái APPROVED),
-- việc lập kế hoạch / GĐ duyệt kế hoạch theo dõi ở "PaymentRequestPlan".status, không chặn chi tiền.
-- Đề nghị đang ở các bước cũ (chờ lập kế hoạch, chờ GĐ duyệt, GĐ trả lại) chuyển về chờ chi; kế hoạch giữ nguyên.
UPDATE "PurchaseTermPaymentRequest"
SET "status" = 'APPROVED', "updatedAt" = NOW()
WHERE "status" IN ('PENDING_BANK_PLAN', 'PENDING_DIRECTOR_APPROVAL', 'DIRECTOR_REJECTED');
