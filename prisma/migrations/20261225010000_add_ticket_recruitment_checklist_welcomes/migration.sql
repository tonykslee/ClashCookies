ALTER TABLE "TicketRecruitment"
ADD COLUMN "checklistDirtyAt" TIMESTAMP(3);

CREATE TABLE "TicketRecruitmentWelcome" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "clanId" INTEGER NOT NULL,
    "clanTag" VARCHAR(16) NOT NULL,
    "abbreviation" VARCHAR(15) NOT NULL,
    "messageId" TEXT NOT NULL,
    "actorDiscordUserId" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TicketRecruitmentWelcome_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TicketRecruitmentWelcome_messageId_key"
ON "TicketRecruitmentWelcome"("messageId");

CREATE INDEX "TicketRecruitmentWelcome_ticketId_sentAt_idx"
ON "TicketRecruitmentWelcome"("ticketId", "sentAt");

CREATE INDEX "TicketRecruitmentWelcome_guildId_clanTag_idx"
ON "TicketRecruitmentWelcome"("guildId", "clanTag");

ALTER TABLE "TicketRecruitmentWelcome"
ADD CONSTRAINT "TicketRecruitmentWelcome_ticketId_fkey"
FOREIGN KEY ("ticketId") REFERENCES "TicketRecruitment"("ticketId") ON DELETE CASCADE ON UPDATE CASCADE;
