-- Markers written before a Discord create so an unconfirmed result can be reconciled after a restart.
ALTER TABLE "Ticket" ADD COLUMN "channelRequestedAt" TIMESTAMP(3);
ALTER TABLE "Ticket" ADD COLUMN "openingRequestedAt" TIMESTAMP(3);
