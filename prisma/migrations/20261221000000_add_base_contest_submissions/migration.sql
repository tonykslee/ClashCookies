-- CreateEnum
CREATE TYPE "BaseContestEntryStatus" AS ENUM ('PENDING', 'PUBLISHED');

-- CreateTable
CREATE TABLE "BaseContestEvent" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "forumChannelId" TEXT NOT NULL,
    "submissionDeadline" TIMESTAMP(3) NOT NULL,
    "createdByDiscordUserId" TEXT NOT NULL,
    "entryCounter" INTEGER NOT NULL DEFAULT 0,
    "maxEntriesPerMember" INTEGER NOT NULL DEFAULT 3,
    "eligibleRoleId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BaseContestEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BaseContestEntry" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "ownerDiscordUserId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "layoutLink" TEXT NOT NULL,
    "layoutId" TEXT NOT NULL,
    "townHall" INTEGER NOT NULL,
    "imageFilename" TEXT NOT NULL,
    "imageContentType" TEXT,
    "imageBytes" INTEGER NOT NULL,
    "imageSha256" TEXT NOT NULL,
    "status" "BaseContestEntryStatus" NOT NULL DEFAULT 'PENDING',
    "threadId" TEXT,
    "starterMessageId" TEXT,
    "claimToken" TEXT,
    "claimedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "syncedVersion" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BaseContestEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BaseContestEvent_guildId_name_key" ON "BaseContestEvent"("guildId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "BaseContestEntry_threadId_key" ON "BaseContestEntry"("threadId");

-- CreateIndex
CREATE UNIQUE INDEX "BaseContestEntry_eventId_sequence_key" ON "BaseContestEntry"("eventId", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "BaseContestEntry_eventId_layoutId_key" ON "BaseContestEntry"("eventId", "layoutId");

-- CreateIndex
CREATE INDEX "BaseContestEntry_eventId_ownerDiscordUserId_idx" ON "BaseContestEntry"("eventId", "ownerDiscordUserId");

-- AddForeignKey
ALTER TABLE "BaseContestEntry" ADD CONSTRAINT "BaseContestEntry_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "BaseContestEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
