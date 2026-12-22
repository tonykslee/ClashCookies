-- CreateTable
CREATE TABLE "TransferPreference" (
    "guildId" TEXT NOT NULL,
    "playerTag" VARCHAR(16) NOT NULL,
    "discordUserId" TEXT NOT NULL,
    "destinationClanTags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TransferPreference_pkey" PRIMARY KEY ("guildId","playerTag")
);

-- CreateIndex
CREATE INDEX "TransferPreference_guildId_discordUserId_idx" ON "TransferPreference"("guildId", "discordUserId");
