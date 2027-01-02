CREATE TYPE "DiscordLevelMilestonePresentOutcome" AS ENUM (
    'PRESENT_ISSUED',
    'PRESENTS_DISABLED',
    'MEMBER_NOT_ENROLLED',
    'EARNING_HELD',
    'WEEKLY_ISSUANCE_CAP'
);

CREATE TYPE "DuskLevelPresentState" AS ENUM ('UNOPENED', 'OPENED');

CREATE TABLE "DiscordLevelProgress" (
    "guildId" TEXT NOT NULL,
    "identityId" UUID NOT NULL,
    "totalXp" BIGINT NOT NULL DEFAULT 0,
    "lastQualifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DiscordLevelProgress_pkey" PRIMARY KEY ("guildId", "identityId")
);

CREATE TABLE "DiscordActivityReceipt" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "identityId" UUID NOT NULL,
    "messageDigest" CHAR(64) NOT NULL,
    "messageAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DiscordActivityReceipt_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DiscordLevelMilestone" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "identityId" UUID NOT NULL,
    "level" INTEGER NOT NULL,
    "crossingXp" BIGINT NOT NULL,
    "reachedAt" TIMESTAMP(3) NOT NULL,
    "presentWeekStart" DATE,
    "presentCapSnapshot" INTEGER,
    "presentOutcome" "DiscordLevelMilestonePresentOutcome" NOT NULL,
    "curveVersion" VARCHAR(64) NOT NULL,
    "presentPolicyVersion" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DiscordLevelMilestone_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DuskLevelPresentWeek" (
    "guildId" TEXT NOT NULL,
    "identityId" UUID NOT NULL,
    "weekStart" DATE NOT NULL,
    "issuedCount" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DuskLevelPresentWeek_pkey" PRIMARY KEY ("guildId", "identityId", "weekStart")
);

CREATE TABLE "DuskLevelPresent" (
    "id" UUID NOT NULL,
    "guildId" TEXT NOT NULL,
    "identityId" UUID NOT NULL,
    "level" INTEGER NOT NULL,
    "milestoneId" TEXT NOT NULL,
    "rewardAmount" INTEGER NOT NULL,
    "policyVersion" VARCHAR(64) NOT NULL,
    "issuedWeekStart" DATE NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "state" "DuskLevelPresentState" NOT NULL DEFAULT 'UNOPENED',
    "openedAt" TIMESTAMP(3),
    "ledgerEntryId" TEXT,
    CONSTRAINT "DuskLevelPresent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DiscordActivityReceipt_guildId_messageDigest_key"
    ON "DiscordActivityReceipt"("guildId", "messageDigest");
CREATE INDEX "DiscordActivityReceipt_identityId_messageAt_idx"
    ON "DiscordActivityReceipt"("identityId", "messageAt");
CREATE INDEX "DiscordActivityReceipt_expiresAt_idx"
    ON "DiscordActivityReceipt"("expiresAt");

CREATE INDEX "DiscordLevelProgress_guildId_totalXp_identityId_idx"
    ON "DiscordLevelProgress"("guildId", "totalXp", "identityId");
CREATE INDEX "DiscordLevelProgress_identityId_idx"
    ON "DiscordLevelProgress"("identityId");

CREATE UNIQUE INDEX "DiscordLevelMilestone_id_guildId_identityId_level_key"
    ON "DiscordLevelMilestone"("id", "guildId", "identityId", "level");
CREATE UNIQUE INDEX "DiscordLevelMilestone_guildId_identityId_level_key"
    ON "DiscordLevelMilestone"("guildId", "identityId", "level");
CREATE INDEX "DiscordLevelMilestone_identityId_reachedAt_idx"
    ON "DiscordLevelMilestone"("identityId", "reachedAt");
CREATE INDEX "DiscordLevelMilestone_guildId_level_reachedAt_idx"
    ON "DiscordLevelMilestone"("guildId", "level", "reachedAt");

CREATE INDEX "DuskLevelPresentWeek_identityId_weekStart_idx"
    ON "DuskLevelPresentWeek"("identityId", "weekStart");

CREATE UNIQUE INDEX "DuskLevelPresent_milestoneId_key"
    ON "DuskLevelPresent"("milestoneId");
CREATE UNIQUE INDEX "DuskLevelPresent_milestoneId_guildId_identityId_level_key"
    ON "DuskLevelPresent"("milestoneId", "guildId", "identityId", "level");
CREATE UNIQUE INDEX "DuskLevelPresent_ledgerEntryId_key"
    ON "DuskLevelPresent"("ledgerEntryId");
CREATE UNIQUE INDEX "DuskLevelPresent_ledgerEntryId_guildId_identityId_key"
    ON "DuskLevelPresent"("ledgerEntryId", "guildId", "identityId");
CREATE UNIQUE INDEX "DuskLevelPresent_guildId_identityId_level_key"
    ON "DuskLevelPresent"("guildId", "identityId", "level");
CREATE INDEX "DuskLevelPresent_guildId_identityId_state_issuedAt_idx"
    ON "DuskLevelPresent"("guildId", "identityId", "state", "issuedAt");
CREATE INDEX "DuskLevelPresent_identityId_issuedWeekStart_idx"
    ON "DuskLevelPresent"("identityId", "issuedWeekStart");

CREATE UNIQUE INDEX "DuskLedgerEntry_id_guildId_beneficiaryIdentityId_key"
    ON "DuskLedgerEntry"("id", "guildId", "beneficiaryIdentityId");

ALTER TABLE "DiscordLevelProgress" ADD CONSTRAINT "DiscordLevelProgress_identityId_fkey"
    FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DiscordActivityReceipt" ADD CONSTRAINT "DiscordActivityReceipt_identityId_fkey"
    FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DiscordLevelMilestone" ADD CONSTRAINT "DiscordLevelMilestone_identityId_fkey"
    FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DuskLevelPresentWeek" ADD CONSTRAINT "DuskLevelPresentWeek_identityId_fkey"
    FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DuskLevelPresent" ADD CONSTRAINT "DuskLevelPresent_identityId_fkey"
    FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DuskLevelPresent" ADD CONSTRAINT "DuskLevelPresent_milestoneId_guildId_identityId_level_fkey"
    FOREIGN KEY ("milestoneId", "guildId", "identityId", "level") REFERENCES "DiscordLevelMilestone"("id", "guildId", "identityId", "level") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DuskLevelPresent" ADD CONSTRAINT "DuskLevelPresent_ledgerEntryId_guildId_identityId_fkey"
    FOREIGN KEY ("ledgerEntryId", "guildId", "identityId") REFERENCES "DuskLedgerEntry"("id", "guildId", "beneficiaryIdentityId") ON DELETE RESTRICT ON UPDATE CASCADE;
