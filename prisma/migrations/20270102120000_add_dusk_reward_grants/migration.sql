-- Additive only: nullable columns on the server shop and two new tables. No existing row is changed or backfilled.
ALTER TABLE "GuildShopItem" ADD COLUMN "durationDays" INTEGER,
  ADD COLUMN "createdBy" TEXT,
  ADD COLUMN "removedBy" TEXT,
  ADD COLUMN "removedAt" TIMESTAMP(3);
ALTER TABLE "GuildShopItem" ADD CONSTRAINT "GuildShopItem_duration_for_roles"
  CHECK ("durationDays" IS NULL OR ("durationDays" BETWEEN 1 AND 365 AND "roleId" IS NOT NULL));

ALTER TABLE "GuildShopPurchase" ADD COLUMN "itemId" TEXT,
  ADD COLUMN "durationDays" INTEGER;

CREATE TYPE "DuskRewardGrantState" AS ENUM ('PENDING', 'ACTIVE', 'FAILED', 'EXPIRED', 'CONSUMED', 'REVOKED');

CREATE TABLE "DuskRewardGrant" (
  "id" TEXT NOT NULL,
  "guildId" TEXT NOT NULL,
  "discordUserId" TEXT NOT NULL,
  "sourceType" VARCHAR(32) NOT NULL,
  "sourceId" VARCHAR(128) NOT NULL,
  "effectKey" VARCHAR(64) NOT NULL,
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
  CONSTRAINT "DuskRewardGrant_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DuskRewardGrant_source" CHECK ("sourceType" IN ('shop', 'nickname', 'sponsorship')),
  CONSTRAINT "DuskRewardGrant_effect_shape" CHECK (
    ("sourceType" = 'nickname' AND "roleId" IS NULL AND "appliedNickname" IS NOT NULL AND "reservationId" IS NOT NULL)
    OR ("sourceType" <> 'nickname' AND "roleId" IS NOT NULL)
  ),
  CONSTRAINT "DuskRewardGrant_rejection_follows_attempt" CHECK ("grantRejectedAt" IS NULL OR "grantAttemptedAt" IS NOT NULL),
  CONSTRAINT "DuskRewardGrant_duration_positive" CHECK ("durationSeconds" IS NULL OR "durationSeconds" > 0),
  CONSTRAINT "DuskRewardGrant_active_shape" CHECK (
    "state" <> 'ACTIVE' OR ("activatedAt" IS NOT NULL AND (("durationSeconds" IS NULL) = ("expiresAt" IS NULL)))
  )
);

CREATE UNIQUE INDEX "DuskRewardGrant_guildId_sourceType_sourceId_discordUserId_key"
  ON "DuskRewardGrant"("guildId", "sourceType", "sourceId", "discordUserId");
CREATE UNIQUE INDEX "DuskRewardGrant_one_open_effect"
  ON "DuskRewardGrant"("guildId", "discordUserId", "effectKey") WHERE "state" IN ('PENDING', 'ACTIVE');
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
  CONSTRAINT "DuskSponsorship_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DuskSponsorship_amounts" CHECK ("priceDuskits" > 0 AND "recipientCount" > 0),
  CONSTRAINT "DuskSponsorship_state" CHECK ("state" IN ('PENDING', 'SETTLED', 'RELEASED'))
);

CREATE UNIQUE INDEX "DuskSponsorship_reservationId_key" ON "DuskSponsorship"("reservationId");
CREATE UNIQUE INDEX "DuskSponsorship_guildId_requestId_key" ON "DuskSponsorship"("guildId", "requestId");
CREATE INDEX "DuskSponsorship_guildId_state_idx" ON "DuskSponsorship"("guildId", "state");
