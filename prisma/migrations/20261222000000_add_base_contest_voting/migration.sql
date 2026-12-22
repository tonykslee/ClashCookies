-- AlterTable: voting stays unconfigured (and therefore closed) until an organizer sets a window.
ALTER TABLE "BaseContestEvent"
    ADD COLUMN "votingOpensAt" TIMESTAMP(3),
    ADD COLUMN "votingClosesAt" TIMESTAMP(3),
    ADD COLUMN "maxVotesPerMember" INTEGER NOT NULL DEFAULT 3,
    ADD COLUMN "voterRoleId" TEXT;

-- CreateTable
CREATE TABLE "BaseContestVote" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "voterDiscordUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BaseContestVote_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BaseContestEntry_eventId_id_key" ON "BaseContestEntry"("eventId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "BaseContestVote_entryId_voterDiscordUserId_key" ON "BaseContestVote"("entryId", "voterDiscordUserId");

-- CreateIndex
CREATE INDEX "BaseContestVote_eventId_voterDiscordUserId_idx" ON "BaseContestVote"("eventId", "voterDiscordUserId");

-- AddForeignKey: the composite reference keeps a vote inside its entry's contest.
ALTER TABLE "BaseContestVote" ADD CONSTRAINT "BaseContestVote_eventId_entryId_fkey" FOREIGN KEY ("eventId", "entryId") REFERENCES "BaseContestEntry"("eventId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterEnum: an organizer withdrawal keeps the row and removes it from the ballot.
ALTER TYPE "BaseContestEntryStatus" ADD VALUE 'WITHDRAWN';

-- AlterTable: which screenshot the forum thread is confirmed to show.
ALTER TABLE "BaseContestEntry" ADD COLUMN "syncedImageSha256" TEXT;
UPDATE "BaseContestEntry" SET "syncedImageSha256" = "imageSha256"
    WHERE "status" = 'PUBLISHED' AND "syncedVersion" >= "version";
