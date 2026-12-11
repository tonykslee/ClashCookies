-- Configurable ordered intro embeds per ticket type, and a guild-wide default embed color.
ALTER TABLE "TicketGuildConfig" ADD COLUMN "defaultEmbedColor" TEXT;

CREATE TABLE "TicketEmbed" (
    "id" TEXT NOT NULL,
    "typeId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "colorHex" TEXT,
    "title" TEXT,
    "description" TEXT,
    "imageUrl" TEXT,
    "thumbnailUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketEmbed_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TicketEmbed_typeId_position_idx" ON "TicketEmbed"("typeId", "position");

ALTER TABLE "TicketEmbed" ADD CONSTRAINT "TicketEmbed_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "TicketType"("id") ON DELETE CASCADE ON UPDATE CASCADE;
