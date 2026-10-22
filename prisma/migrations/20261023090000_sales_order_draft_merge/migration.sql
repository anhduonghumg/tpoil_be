-- Đơn lẻ nằm ở nháp (số tạm N<stt>) cho Sale gom/gộp các "Đơn 1, 2, 3…" của khách
-- thành một đơn trước khi gửi duyệt; gửi duyệt mới cấp số BH chính thức.

ALTER TABLE "SalesOrder"
  ADD COLUMN "draftNo" TEXT,
  ADD COLUMN "mergedIntoOrderId" UUID;

CREATE UNIQUE INDEX "SalesOrder_draftNo_key" ON "SalesOrder"("draftNo");
CREATE INDEX "SalesOrder_mergedIntoOrderId_idx" ON "SalesOrder"("mergedIntoOrderId");

ALTER TABLE "SalesOrder"
  ADD CONSTRAINT "SalesOrder_mergedIntoOrderId_fkey"
  FOREIGN KEY ("mergedIntoOrderId") REFERENCES "SalesOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Số "Đơn k" khách ghi trong tin nhắn, giữ trên từng chuyến xe để đối chiếu.
ALTER TABLE "SalesOrderLine" ADD COLUMN "customerOrderRef" TEXT;
