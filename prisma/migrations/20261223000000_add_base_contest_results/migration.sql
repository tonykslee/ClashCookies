-- AlterTable: results stay unpublished until an organizer picks a channel and confirms a preview.
ALTER TABLE "BaseContestEvent"
    ADD COLUMN "resultsChannelId" TEXT,
    ADD COLUMN "resultsPlaces" INTEGER NOT NULL DEFAULT 3,
    ADD COLUMN "resultsContent" TEXT,
    ADD COLUMN "resultsClaimToken" TEXT,
    ADD COLUMN "resultsClaimedAt" TIMESTAMP(3),
    ADD COLUMN "resultsAttemptedAt" TIMESTAMP(3),
    ADD COLUMN "resultsMessageId" TEXT,
    ADD COLUMN "resultsPublishedAt" TIMESTAMP(3),
    ADD COLUMN "resultsPublishedByDiscordUserId" TEXT;

-- AlterTable: the organizer's manual order inside a tie.
ALTER TABLE "BaseContestEntry" ADD COLUMN "tiebreakOrder" INTEGER;
