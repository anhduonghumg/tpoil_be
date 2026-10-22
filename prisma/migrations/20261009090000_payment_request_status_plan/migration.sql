-- Tách riêng: Postgres không cho dùng giá trị enum vừa thêm trong cùng transaction, mà
-- migration kế tiếp chuyển các đề nghị đang dở sang trạng thái mới.
ALTER TYPE "public"."TermPaymentRequestStatus" ADD VALUE IF NOT EXISTS 'PENDING_BANK_PLAN';
ALTER TYPE "public"."TermPaymentRequestStatus" ADD VALUE IF NOT EXISTS 'APPROVED';
