-- CreateTable
CREATE TABLE "FwaBaseSwapAcknowledgment" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "postKey" TEXT NOT NULL,
    "playerTag" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "discordUserId" TEXT NOT NULL,
    "warStartTime" TIMESTAMP(3),
    "acknowledgedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FwaBaseSwapAcknowledgment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DuskContributionWeek" (
    "guildId" TEXT NOT NULL,
    "playerTag" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "weekStart" TIMESTAMP(3) NOT NULL,
    "donated" INTEGER NOT NULL DEFAULT 0,
    "received" INTEGER NOT NULL DEFAULT 0,
    "capitalContributed" INTEGER NOT NULL DEFAULT 0,
    "lastDonated" INTEGER,
    "lastReceived" INTEGER,
    "lastCapitalTotal" INTEGER,
    "firstObservedAt" TIMESTAMP(3) NOT NULL,
    "lastObservedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DuskContributionWeek_pkey" PRIMARY KEY ("guildId","playerTag","clanTag","weekStart")
);

-- CreateIndex
CREATE INDEX "FwaBaseSwapAcknowledgment_guildId_acknowledgedAt_idx" ON "FwaBaseSwapAcknowledgment"("guildId", "acknowledgedAt");

-- CreateIndex
CREATE UNIQUE INDEX "FwaBaseSwapAcknowledgment_postKey_playerTag_section_key" ON "FwaBaseSwapAcknowledgment"("postKey", "playerTag", "section");

-- CreateIndex
CREATE INDEX "DuskContributionWeek_guildId_weekStart_idx" ON "DuskContributionWeek"("guildId", "weekStart");
