-- Per-server clan list, separate from the FWA "TrackedClan" registry. No backfill.
CREATE TABLE "GuildClan" (
    "guildId" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "name" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GuildClan_pkey" PRIMARY KEY ("guildId", "clanTag")
);

CREATE INDEX "GuildClan_clanTag_idx" ON "GuildClan"("clanTag");
