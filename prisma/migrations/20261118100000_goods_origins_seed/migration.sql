-- Nguồn gốc hàng có sẵn (trước đây là lựa chọn cố định "Nguồn hàng (nhà máy)" ở đơn Hải Linh).
INSERT INTO "GoodsOrigin" ("code", "name", "updatedAt") VALUES
    ('BSR', 'NMLD Bình Sơn', CURRENT_TIMESTAMP),
    ('NSRP', 'NMLD Nghi Sơn', CURRENT_TIMESTAMP),
    ('NK', 'hàng nhập khẩu', CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;
