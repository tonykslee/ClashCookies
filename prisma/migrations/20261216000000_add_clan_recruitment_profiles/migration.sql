-- Additive: clan recruitment profiles and applicant preferences. No existing column or row changes.
ALTER TABLE "TicketRecruitment" ADD COLUMN "preferredType" TEXT;
ALTER TABLE "TicketRecruitment" ADD COLUMN "familyFriendlyRequired" BOOLEAN;
ALTER TABLE "TicketRecruitment" ADD COLUMN "preferencesUpdatedAt" TIMESTAMP(3);

CREATE TABLE "ClanRecruitmentProfile" (
    "guildId" TEXT NOT NULL,
    "clanTag" VARCHAR(16) NOT NULL,
    "blacklistType" VARCHAR(1),
    "familyFriendly" BOOLEAN,
    "acceptingRecruits" BOOLEAN,
    "updatedByDiscordUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClanRecruitmentProfile_pkey" PRIMARY KEY ("guildId","clanTag")
);
