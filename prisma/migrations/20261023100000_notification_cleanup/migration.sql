-- Dọn thông báo một lần, đi cùng đợt sửa luồng thông báo:
--  1. Thông báo cũ tạo trước khi có phân tab (tab GENERAL) không thuộc tab nào, chỉ làm rối "Tất cả".
--  2. Việc "Cần xử lý" mà chứng từ đã đi qua bước đó nhưng chưa từng được đóng (trước đây nhiều luồng
--     không có chỗ đóng việc). Từ nay các luồng tự đóng việc; ở đây chỉ dọn phần tồn đọng.
-- Chỉ đóng việc khi chứng từ chắc chắn không còn ở bước cần xử lý, việc còn hiệu lực thì giữ nguyên.

-- 1. Thông báo cũ không phân tab: cho hết hạn ngay (bộ dọn định kỳ sẽ xóa sau).
UPDATE "Notification"
SET "expiresAt" = now()
WHERE "tab" = 'GENERAL'
  AND ("expiresAt" IS NULL OR "expiresAt" > now());

-- 2. Việc tồn đọng.
WITH stale AS (
    SELECT w.id
    FROM "NotificationWorkItem" w
    WHERE w.status = 'OPEN'
      AND (
        -- Loại thông báo đã bỏ (yêu cầu rút chưa có lô nguồn).
        w.action = 'SELECT_WITHDRAWAL_SOURCE'
        -- Duyệt đơn bán: nguồn "<orderId>:<loại duyệt>", còn hiệu lực khi yêu cầu duyệt loại đó đang chờ.
        OR (w.action = 'APPROVE_SALES_ORDER' AND NOT EXISTS (
            SELECT 1 FROM "SalesApprovalRequest" r
            JOIN "SalesOrder" o ON o.id = r."salesOrderId"
            WHERE w."sourceId" = o.id::text || ':' || r.type::text
              AND r.status = 'PENDING' AND r."approvalCycle" = o."approvalCycle" AND o.status = 'PENDING_REVIEW'))
        OR (w.action = 'FIX_SALES_ORDER' AND NOT EXISTS (
            SELECT 1 FROM "SalesOrder" o WHERE o.id::text = w."sourceId" AND o.status = 'REJECTED'))
        OR (w.action = 'CREATE_PURCHASE_FOR_SALES_ORDER' AND NOT EXISTS (
            SELECT 1 FROM "SalesOrder" o WHERE o.id::text = w."sourceId" AND o.status = 'AWAITING_STOCK'))
        -- Rút hàng: việc duyệt (nguồn SALES_WITHDRAWAL_APPROVAL) và việc sửa phiếu bị từ chối.
        OR (w."sourceType" = 'SALES_WITHDRAWAL_APPROVAL' AND NOT EXISTS (
            SELECT 1 FROM "SalesLotWithdrawalRequest" q WHERE q.id::text = w."sourceId" AND q.status = 'PENDING_REVIEW'))
        OR (w."sourceType" = 'SALES_WITHDRAWAL' AND NOT EXISTS (
            SELECT 1 FROM "SalesLotWithdrawalRequest" q WHERE q.id::text = w."sourceId" AND q.status = 'REJECTED'))
        -- Lệnh xuất: kho xác nhận khi lệnh đang chờ kho; Sale sửa khi lệnh bị kho trả lại.
        OR (w.action = 'CONFIRM_SALES_DELIVERY' AND NOT EXISTS (
            SELECT 1 FROM "SalesDelivery" d WHERE d.id::text = w."sourceId" AND d.status = 'READY'))
        OR (w.action = 'FIX_SALES_DELIVERY' AND NOT EXISTS (
            SELECT 1 FROM "SalesDelivery" d WHERE d.id::text = w."sourceId" AND d.status = 'RETURNED'))
        -- Vận chuyển: còn việc khi đội xe chưa nhận chuyến.
        OR (w.action = 'VIEW_SALES_TRANSPORT_REQUEST' AND NOT EXISTS (
            SELECT 1 FROM "SalesOrderTransportRequest" t WHERE t.id::text = w."sourceId" AND t.status = 'NEW'))
        -- Đơn mua lô chờ duyệt.
        OR (w.action = 'REVIEW_PURCHASE_ORDER' AND NOT EXISTS (
            SELECT 1 FROM "PurchaseOrder" p WHERE p.id::text = w."sourceId" AND p.status = 'DRAFT'))
        -- Đề nghị thanh toán mua hàng theo từng bước.
        OR (w.action = 'PLAN_PURCHASE_PAYMENT' AND NOT EXISTS (
            SELECT 1 FROM "PurchaseTermPaymentRequest" q WHERE q.id::text = w."sourceId"
              AND q.status IN ('PENDING_BANK_PLAN', 'DIRECTOR_REJECTED')))
        OR (w.action = 'REVIEW_PURCHASE_PAYMENT' AND NOT EXISTS (
            SELECT 1 FROM "PurchaseTermPaymentRequest" q WHERE q.id::text = w."sourceId"
              AND q.status = 'PENDING_DIRECTOR_APPROVAL'))
        OR (w.action = 'EDIT_PURCHASE_PAYMENT' AND NOT EXISTS (
            SELECT 1 FROM "PurchaseTermPaymentRequest" q WHERE q.id::text = w."sourceId"
              AND q.status IN ('BANK_RETURNED', 'DIRECTOR_REJECTED')))
      )
)
UPDATE "NotificationWorkItem" w
SET status = 'COMPLETED', "completedAt" = now(), "updatedAt" = now()
FROM stale
WHERE w.id = stale.id;
