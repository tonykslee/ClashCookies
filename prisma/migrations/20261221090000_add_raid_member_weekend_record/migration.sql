-- AlterTable
ALTER TABLE "RaidDistrictHitHistory" ADD COLUMN "evidenceFinal" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "RaidDistrictHitHistory" ADD COLUMN "firstSeenAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "RaidMemberWeekendRecord" (
    "id" SERIAL NOT NULL,
    "guildId" TEXT NOT NULL,
    "sourceClanTag" VARCHAR(16) NOT NULL,
    "raidSeasonStartTime" TIMESTAMP(3) NOT NULL,
    "raidSeasonEndTime" TIMESTAMP(3),
    "playerTag" VARCHAR(16) NOT NULL,
    "playerName" TEXT,
    "attacksUsed" INTEGER,
    "attackLimit" INTEGER,
    "bonusAttackLimit" INTEGER,
    "capitalResourcesLooted" INTEGER,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "evidenceFinal" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RaidMemberWeekendRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RaidMemberWeekendRecord_guildId_sourceClanTag_raidSeasonSta_key" ON "RaidMemberWeekendRecord"("guildId", "sourceClanTag", "raidSeasonStartTime", "playerTag");

-- CreateIndex
CREATE INDEX "RaidMemberWeekendRecord_guildId_playerTag_raidSeasonStartTi_idx" ON "RaidMemberWeekendRecord"("guildId", "playerTag", "raidSeasonStartTime");

-- CreateIndex
CREATE INDEX "RaidMemberWeekendRecord_guildId_sourceClanTag_raidSeasonSta_idx" ON "RaidMemberWeekendRecord"("guildId", "sourceClanTag", "raidSeasonStartTime");
