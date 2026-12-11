-- Opt-in FWA recruitment onboarding for ticket types, and its per-ticket state.
ALTER TABLE "TicketType" ADD COLUMN "recruitmentEnabled" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "TicketRecruitment" (
    "ticketId" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "readyAt" TIMESTAMP(3),
    "reviewChannelId" TEXT,
    "reviewMessageId" TEXT,
    "reviewRequestedAt" TIMESTAMP(3),
    "reviewNotifiedAt" TIMESTAMP(3),
    "reviewDirtyAt" TIMESTAMP(3),
    "settledAt" TIMESTAMP(3),
    "uploadToken" TEXT,
    "uploadStartedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketRecruitment_pkey" PRIMARY KEY ("ticketId")
);

CREATE TABLE "TicketRecruitmentAccount" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "playerTag" TEXT NOT NULL,
    "playerName" TEXT,
    "claimedWeight" INTEGER,
    "weightRevision" INTEGER NOT NULL DEFAULT 0,
    "weightStatus" TEXT NOT NULL DEFAULT 'NONE',
    "weightReasons" TEXT[],
    "weightNote" TEXT,
    "weightDecidedByUserId" TEXT,
    "weightDecidedAt" TIMESTAMP(3),
    "baseRevision" INTEGER NOT NULL DEFAULT 0,
    "baseStatus" TEXT NOT NULL DEFAULT 'NONE',
    "baseReasons" TEXT[],
    "baseNote" TEXT,
    "baseDecidedByUserId" TEXT,
    "baseDecidedAt" TIMESTAMP(3),
    "baseEvidenceChannelId" TEXT,
    "baseEvidenceMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketRecruitmentAccount_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TicketRecruitmentAccount_ticketId_playerTag_key" ON "TicketRecruitmentAccount"("ticketId", "playerTag");

ALTER TABLE "TicketRecruitment" ADD CONSTRAINT "TicketRecruitment_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TicketRecruitmentAccount" ADD CONSTRAINT "TicketRecruitmentAccount_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "TicketRecruitment"("ticketId") ON DELETE CASCADE ON UPDATE CASCADE;
