-- Lần gần nhất tải file / ZIP bản công ty ký để gửi khách: hiện trạng thái "Đã gửi khách", tránh gửi lại.
ALTER TABLE "SigningDocument" ADD COLUMN "sentAt" TIMESTAMPTZ(6);
