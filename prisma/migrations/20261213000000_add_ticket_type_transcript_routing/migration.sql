-- Optional per-type transcript routing; null/empty inherits the guild-wide setup.
ALTER TABLE "TicketType" ADD COLUMN "transcriptChannelId" TEXT,
ADD COLUMN "transcriptViewerRoleIds" TEXT[];

-- The roles that could read each archive when its upload started (empty for tickets archived before this).
ALTER TABLE "Ticket" ADD COLUMN "transcriptViewerRoleIds" TEXT[];
