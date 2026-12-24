-- CreateTable
CREATE TABLE "CwlSeasonDraft" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "season" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'DRAFT',
    "settings" JSONB NOT NULL,
    "presets" JSONB NOT NULL,
    "publishLeaseToken" TEXT,
    "publishLeaseExpiresAt" TIMESTAMP(3),
    "indexRefs" JSONB,
    "createdByDiscordUserId" TEXT,
    "updatedByDiscordUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CwlSeasonDraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CwlSeasonDraftClan" (
    "id" TEXT NOT NULL,
    "draftId" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "name" TEXT,
    "leagueName" TEXT,
    "clanType" TEXT NOT NULL DEFAULT 'LAZY',
    "isNewSeed" BOOLEAN NOT NULL DEFAULT false,
    "seedTarget" TEXT,
    "decision" TEXT,
    "overrides" JSONB,
    "rosterId" TEXT,
    "publishProgress" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CwlSeasonDraftClan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CwlSeasonDraft_guildId_season_key" ON "CwlSeasonDraft"("guildId", "season");

-- CreateIndex
CREATE UNIQUE INDEX "CwlSeasonDraftClan_draftId_clanTag_key" ON "CwlSeasonDraftClan"("draftId", "clanTag");

-- AddForeignKey
ALTER TABLE "CwlSeasonDraftClan" ADD CONSTRAINT "CwlSeasonDraftClan_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "CwlSeasonDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE;
