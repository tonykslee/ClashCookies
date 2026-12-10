-- CreateEnum
CREATE TYPE "TicketStatus" AS ENUM ('PROVISIONING', 'OPEN', 'CLOSING', 'CLOSED', 'FAILED');

-- CreateTable
CREATE TABLE "TicketGuildConfig" (
    "guildId" TEXT NOT NULL,
    "transcriptChannelId" TEXT NOT NULL,
    "transcriptViewerRoleIds" TEXT[],
    "nextNumber" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketGuildConfig_pkey" PRIMARY KEY ("guildId")
);

-- CreateTable
CREATE TABLE "TicketPanel" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "imageUrl" TEXT,
    "messageChannelId" TEXT,
    "messageId" TEXT,
    "publishedAt" TIMESTAMP(3),
    "publishClaimToken" TEXT,
    "publishClaimedAt" TIMESTAMP(3),
    "pendingSendAt" TIMESTAMP(3),
    "pendingSendChannelId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketPanel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TicketType" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "panelId" TEXT,
    "label" TEXT NOT NULL,
    "description" TEXT,
    "emoji" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "categoryId" TEXT NOT NULL,
    "nameTemplate" TEXT NOT NULL DEFAULT '{number}-{type}-{username}',
    "staffRoleIds" TEXT[],
    "mentionRoleIds" TEXT[],
    "mentionOpener" BOOLEAN NOT NULL DEFAULT true,
    "mentionHere" BOOLEAN NOT NULL DEFAULT false,
    "openingTitle" TEXT,
    "openingBody" TEXT,
    "openingImageUrl" TEXT,
    "claimEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketType_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Ticket" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "typeId" TEXT NOT NULL,
    "typeLabel" TEXT NOT NULL,
    "staffRoleIds" TEXT[],
    "openerUserId" TEXT NOT NULL,
    "openerUsername" TEXT NOT NULL,
    "openerDisplayName" TEXT NOT NULL,
    "status" "TicketStatus" NOT NULL DEFAULT 'PROVISIONING',
    "openKey" TEXT,
    "channelId" TEXT,
    "openingMessageId" TEXT,
    "claimedByUserId" TEXT,
    "claimedAt" TIMESTAMP(3),
    "closeAt" TIMESTAMP(3),
    "closeRequestedByUserId" TEXT,
    "closedByUserId" TEXT,
    "closedAt" TIMESTAMP(3),
    "transcriptChannelId" TEXT,
    "transcriptMessageId" TEXT,
    "workClaimToken" TEXT,
    "workClaimedAt" TIMESTAMP(3),
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Ticket_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TicketPanel_guildId_key_key" ON "TicketPanel"("guildId", "key");

-- CreateIndex
CREATE INDEX "TicketType_panelId_sortOrder_idx" ON "TicketType"("panelId", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "TicketType_guildId_key_key" ON "TicketType"("guildId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "Ticket_openKey_key" ON "Ticket"("openKey");

-- CreateIndex
CREATE UNIQUE INDEX "Ticket_channelId_key" ON "Ticket"("channelId");

-- CreateIndex
CREATE INDEX "Ticket_status_closeAt_idx" ON "Ticket"("status", "closeAt");

-- CreateIndex
CREATE INDEX "Ticket_guildId_openerUserId_idx" ON "Ticket"("guildId", "openerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Ticket_guildId_number_key" ON "Ticket"("guildId", "number");

-- AddForeignKey
ALTER TABLE "TicketType" ADD CONSTRAINT "TicketType_panelId_fkey" FOREIGN KEY ("panelId") REFERENCES "TicketPanel"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "TicketType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

