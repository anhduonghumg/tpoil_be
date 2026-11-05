-- Vai trò "Đối tác khác" cho đối tác không thuộc nhóm dịch vụ nào.
ALTER TYPE "PartyRoleType" ADD VALUE IF NOT EXISTS 'OTHER';
ALTER TYPE "OperationalPartyRole" ADD VALUE IF NOT EXISTS 'OTHER';
