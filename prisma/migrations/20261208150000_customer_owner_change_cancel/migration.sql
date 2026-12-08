-- Hủy dòng lịch sử người phụ trách nhập nhầm (giữ lại để tra cứu, không còn được tính).
ALTER TABLE "public"."CustomerOwnerChange" ADD COLUMN "cancelledAt" TIMESTAMPTZ(6),
ADD COLUMN "cancelledById" UUID,
ADD COLUMN "cancelReason" TEXT;
