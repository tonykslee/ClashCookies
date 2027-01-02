-- Additive only: nullable columns on the server shop and two new tables. No existing row is changed or backfilled.
-- Kept to the routine-release grammar (scripts/migration_compatibility.py): no CHECK or partial index. The code
-- that writes these tables validates their shape.
ALTER TABLE "GuildShopItem" ADD COLUMN "durationDays" INTEGER;
ALTER TABLE "GuildShopItem" ADD COLUMN "createdBy" TEXT;
ALTER TABLE "GuildShopItem" ADD COLUMN "removedBy" TEXT;
ALTER TABLE "GuildShopItem" ADD COLUMN "removedAt" TIMESTAMP(3);
ALTER TABLE "GuildShopPurchase" ADD COLUMN "itemId" TEXT;
ALTER TABLE "GuildShopPurchase" ADD COLUMN "durationDays" INTEGER;

CREATE TYPE "DuskRewardGrantState" AS ENUM ('PENDING', 'ACTIVE', 'FAILED', 'EXPIRED', 'CONSUMED', 'REVOKED');

CREATE TABLE "DuskRewardGrant" (
  "id" TEXT NOT NULL,
  "guildId" TEXT NOT NULL,
  "discordUserId" TEXT NOT NULL,
  "sourceType" VARCHAR(32) NOT NULL,
  "sourceId" VARCHAR(128) NOT NULL,
  "effectKey" VARCHAR(64) NOT NULL,
  "openEffectKey" VARCHAR(64),
  "state" "DuskRewardGrantState" NOT NULL DEFAULT 'PENDING',
  "roleId" VARCHAR(32),
  "previousNickname" VARCHAR(32),
  "appliedNickname" VARCHAR(32),
  "durationSeconds" INTEGER,
  "priceDuskits" INTEGER,
  "configRevision" INTEGER,
  "reservationId" TEXT,
  "grantAttemptedAt" TIMESTAMP(3),
  "grantRejectedAt" TIMESTAMP(3),
  "activatedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3),
  "endReason" VARCHAR(500),
  "endedByUserId" TEXT,
  "nextAttemptAt" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lastProblem" VARCHAR(200),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DuskRewardGrant_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DuskRewardGrant_guildId_sourceType_sourceId_discordUserId_key"
  ON "DuskRewardGrant"("guildId", "sourceType", "sourceId", "discordUserId");
-- Holds the effect key while the grant is open and NULL once it ends, so one open effect per member stays unique.
CREATE UNIQUE INDEX "DuskRewardGrant_guildId_discordUserId_openEffectKey_key"
  ON "DuskRewardGrant"("guildId", "discordUserId", "openEffectKey");
CREATE INDEX "DuskRewardGrant_state_nextAttemptAt_idx" ON "DuskRewardGrant"("state", "nextAttemptAt");
CREATE INDEX "DuskRewardGrant_guildId_discordUserId_state_idx" ON "DuskRewardGrant"("guildId", "discordUserId", "state");

CREATE TABLE "DuskSponsorship" (
  "id" TEXT NOT NULL,
  "guildId" TEXT NOT NULL,
  "sponsorDiscordUserId" TEXT NOT NULL,
  "clanTag" VARCHAR(16) NOT NULL,
  "requestId" VARCHAR(128) NOT NULL,
  "reservationId" TEXT NOT NULL,
  "roleId" VARCHAR(32) NOT NULL,
  "priceDuskits" INTEGER NOT NULL,
  "configRevision" INTEGER NOT NULL,
  "recipientCount" INTEGER NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "DuskSponsorship_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DuskSponsorship_reservationId_key" ON "DuskSponsorship"("reservationId");
CREATE UNIQUE INDEX "DuskSponsorship_guildId_requestId_key" ON "DuskSponsorship"("guildId", "requestId");
CREATE INDEX "DuskSponsorship_guildId_state_idx" ON "DuskSponsorship"("guildId", "state");
