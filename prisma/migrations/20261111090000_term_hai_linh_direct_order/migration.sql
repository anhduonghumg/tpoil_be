-- Hải Linh không có bảng giá tạm tính: đơn đặt hàng lập thẳng theo giá bán lẻ − chiết khấu tạm tính.
UPDATE "public"."TermPurchaseProfile" SET "flowType" = 'DIRECT_ORDER' WHERE "pricingMethod" = 'HAI_LINH';
