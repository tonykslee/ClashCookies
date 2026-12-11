-- Optional per-type transcript routing; null/empty inherits the guild-wide setup.
ALTER TABLE "TicketType" ADD COLUMN "transcriptChannelId" TEXT,
ADD COLUMN "transcriptViewerRoleIds" TEXT[];
