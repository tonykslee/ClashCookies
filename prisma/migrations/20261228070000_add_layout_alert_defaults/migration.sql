-- Additive only: existing alerts keep their mode and channel, with 28 days and the poster mention.
ALTER TABLE "LayoutAlertConfig" ADD COLUMN "days" INTEGER NOT NULL DEFAULT 28;
ALTER TABLE "LayoutAlertConfig" ADD COLUMN "off" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "LayoutAlertConfig" ADD COLUMN "pingPoster" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "LayoutAlertConfig" ADD COLUMN "guildId" TEXT;
ALTER TABLE "LayoutAlertConfig" ADD COLUMN "pings" TEXT;

CREATE TABLE "LayoutCollectionAlert" (
    "guildId" TEXT NOT NULL,
    "collectionKey" TEXT NOT NULL,
    "mode" "LayoutAlertMode" NOT NULL,
    "customChannelId" TEXT,
    "days" INTEGER NOT NULL DEFAULT 28,
    "pings" TEXT,
    "updatedByDiscordUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LayoutCollectionAlert_pkey" PRIMARY KEY ("guildId","collectionKey")
);
