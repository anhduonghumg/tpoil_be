-- Tách riêng: Postgres không cho dùng giá trị enum vừa thêm trong cùng transaction, mà
-- migration kế tiếp cần nó trong ràng buộc CHECK của InventoryPosting.
ALTER TYPE "public"."InventoryPostingKind" ADD VALUE IF NOT EXISTS 'SALES_RETURN';
