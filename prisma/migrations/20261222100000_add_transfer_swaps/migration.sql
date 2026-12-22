-- CreateEnum
CREATE TYPE "TransferSwapStatus" AS ENUM ('PROPOSED', 'ACCEPTED', 'VERIFIED', 'DECLINED', 'EXPIRED', 'FAILED');

-- CreateEnum
CREATE TYPE "TransferRewardStatus" AS ENUM ('PENDING', 'PAID', 'SKIPPED', 'FAILED');

-- CreateTable
CREATE TABLE "TransferSwap" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "status" "TransferSwapStatus" NOT NULL DEFAULT 'PROPOSED',
    "proposerDiscordUserId" TEXT NOT NULL,
    "counterpartDiscordUserId" TEXT NOT NULL,
    "referenceGenerationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "proposalExpiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "verifiedSyncTime" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "closedReason" TEXT,

    CONSTRAINT "TransferSwap_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TransferSwapLeg" (
    "swapId" TEXT NOT NULL,
    "playerTag" VARCHAR(16) NOT NULL,
    "discordUserId" TEXT NOT NULL,
    "identityId" UUID,
    "fromClanTag" VARCHAR(16) NOT NULL,
    "toClanTag" VARCHAR(16) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "sourceHomePeriodId" TEXT,
    "moveReward" "TransferRewardStatus" NOT NULL DEFAULT 'PENDING',
    "retention" "TransferRewardStatus" NOT NULL DEFAULT 'PENDING',
    "retentionSyncTime" TIMESTAMP(3),

    CONSTRAINT "TransferSwapLeg_pkey" PRIMARY KEY ("swapId","playerTag")
);

-- CreateIndex
CREATE INDEX "TransferSwap_guildId_status_idx" ON "TransferSwap"("guildId", "status");

-- CreateIndex
CREATE INDEX "TransferSwapLeg_discordUserId_idx" ON "TransferSwapLeg"("discordUserId");

-- CreateIndex
CREATE INDEX "TransferSwapLeg_playerTag_idx" ON "TransferSwapLeg"("playerTag");

-- AddForeignKey
ALTER TABLE "TransferSwapLeg" ADD CONSTRAINT "TransferSwapLeg_swapId_fkey" FOREIGN KEY ("swapId") REFERENCES "TransferSwap"("id") ON DELETE CASCADE ON UPDATE CASCADE;
