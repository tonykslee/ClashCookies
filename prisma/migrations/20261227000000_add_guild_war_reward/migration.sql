CREATE TABLE "GuildWarReward" (
    "guildId" TEXT NOT NULL,
    "participation" INTEGER NOT NULL,
    "sixPackBonus" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GuildWarReward_pkey" PRIMARY KEY ("guildId")
);
