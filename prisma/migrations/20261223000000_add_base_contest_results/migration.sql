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

-- AlterTable: which revision a judge finished reviewing, and its error count.
ALTER TABLE "BaseContestEntry"
    ADD COLUMN "auditedVersion" INTEGER,
    ADD COLUMN "auditedErrorCount" INTEGER,
    ADD COLUMN "auditedByDiscordUserId" TEXT,
    ADD COLUMN "auditedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "BaseContestViolation" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "entryVersion" INTEGER NOT NULL,
    "rule" TEXT NOT NULL,
    "explanation" TEXT NOT NULL,
    "judgeDiscordUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),
    "removedByDiscordUserId" TEXT,

    CONSTRAINT "BaseContestViolation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BaseContestViolation_entryId_number_key" ON "BaseContestViolation"("entryId", "number");

-- AddForeignKey
ALTER TABLE "BaseContestViolation" ADD CONSTRAINT "BaseContestViolation_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "BaseContestEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;
