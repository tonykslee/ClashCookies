CREATE TABLE "FwaBaseSwapPublication" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "clanTag" TEXT NOT NULL,
    "warStartTime" TIMESTAMP(3) NOT NULL,
    "opponentTag" TEXT NOT NULL,
    "rosterComplete" BOOLEAN NOT NULL,
    "rosterTags" TEXT[],
    "warBaseTags" TEXT[],
    "fwaBaseTags" TEXT[],
    "baseErrorTags" TEXT[],
    "listedUserIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "messageId" TEXT,
    "postedAt" TIMESTAMP(3),

    CONSTRAINT "FwaBaseSwapPublication_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "FwaBaseSwapPublication_guildId_warStartTime_idx" ON "FwaBaseSwapPublication"("guildId", "warStartTime");
