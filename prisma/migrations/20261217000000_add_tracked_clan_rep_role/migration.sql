-- Additive: optional clan-specific rep notification role ID. No existing column or row changes.
ALTER TABLE "TrackedClan" ADD COLUMN "repRoleId" TEXT;
