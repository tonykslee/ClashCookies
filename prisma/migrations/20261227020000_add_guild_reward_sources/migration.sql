ALTER TABLE "GuildWarReward" ADD COLUMN "speedBonus" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "GuildWarReward" ADD COLUMN "cwlAttack" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "GuildWarReward" ADD COLUMN "cwlThreeStar" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "GuildWarReward" ADD COLUMN "raidAllAttacks" INTEGER NOT NULL DEFAULT 4;
ALTER TABLE "GuildWarReward" ADD COLUMN "donationWeek" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "GuildWarReward" ADD COLUMN "activeWeek" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "GuildWarReward" ADD COLUMN "clanGames" INTEGER NOT NULL DEFAULT 4;

CREATE TABLE "GuildClanMemberWeek" (
    "clanTag" TEXT NOT NULL,
    "weekStart" TIMESTAMP(3) NOT NULL,
    "playerTag" TEXT NOT NULL,
    "donations" INTEGER NOT NULL,
    "lastDonationCount" INTEGER NOT NULL,
    "lastSignature" TEXT NOT NULL,
    "activeDays" INTEGER NOT NULL,

    CONSTRAINT "GuildClanMemberWeek_pkey" PRIMARY KEY ("clanTag","weekStart","playerTag")
);
