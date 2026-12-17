-- Loại thương nhân: thêm Mua bán trực tiếp bán buôn (MBTTBB) và bán lẻ (MBTTBL) - khách hàng, chỉ bán cho họ.
ALTER TYPE "public"."PartyRoleType" ADD VALUE 'MBTTBB';
ALTER TYPE "public"."PartyRoleType" ADD VALUE 'MBTTBL';
