-- Additive: optional clan-specific rep notification role ID. No existing column or row changes.
-- Unique so two clans can never share (and fight over the holders of) one rep role; NULLs are not constrained.
ALTER TABLE "TrackedClan" ADD COLUMN "repRoleId" TEXT;
CREATE UNIQUE INDEX "TrackedClan_repRoleId_key" ON "TrackedClan"("repRoleId");
