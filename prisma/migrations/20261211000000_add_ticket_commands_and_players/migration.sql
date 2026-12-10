-- Guild-configured ticket shortcuts, and staff-managed player associations for ticket search.
ALTER TABLE "Ticket" ADD COLUMN "closeNoticeMessageId" TEXT,
ADD COLUMN "closeBlockedNoticeAt" TIMESTAMP(3);

CREATE TABLE "TicketCommand" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "response" TEXT NOT NULL,
    "closeAfterMinutes" INTEGER,
    "roleIds" TEXT[],
    "typeIds" TEXT[],
    "clanName" TEXT,
    "clanLink" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketCommand_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "TicketPlayer" (
    "ticketId" TEXT NOT NULL,
    "playerTag" TEXT NOT NULL,
    "playerName" TEXT,
    "addedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TicketPlayer_pkey" PRIMARY KEY ("ticketId","playerTag")
);

CREATE UNIQUE INDEX "TicketCommand_guildId_trigger_key" ON "TicketCommand"("guildId", "trigger");

CREATE INDEX "TicketPlayer_playerTag_idx" ON "TicketPlayer"("playerTag");

ALTER TABLE "TicketPlayer" ADD CONSTRAINT "TicketPlayer_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;
