-- Additive: per-server setup state. The true default marks every clan listed before setup existed, which is how
-- those servers are backfilled as turned on without rewriting data; the application stores false on new rows.
-- One column per statement keeps this inside the automatic migration grammar.
ALTER TABLE "GuildClan" ADD COLUMN     "disabledFeatures" JSONB;
ALTER TABLE "GuildClan" ADD COLUMN     "preSetup" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "GuildSetup" (
    "guildId" TEXT NOT NULL,
    "step" TEXT,
    "features" JSONB,
    "activatedAt" TIMESTAMP(3),
    "waitlistedAt" TIMESTAMP(3),
    "leaderRoleId" TEXT,
    "welcomeChannelId" TEXT,
    "welcomeMessageId" TEXT,
    "introPostedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GuildSetup_pkey" PRIMARY KEY ("guildId")
);
