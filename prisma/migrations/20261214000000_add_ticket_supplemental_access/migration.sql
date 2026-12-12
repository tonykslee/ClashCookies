-- Supplemental ticket participants added with /ticket add (empty for existing tickets).
ALTER TABLE "Ticket" ADD COLUMN "supplementalUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "supplementalRoleIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
