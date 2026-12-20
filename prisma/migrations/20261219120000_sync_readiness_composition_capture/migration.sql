-- Additive: composition observed at the sync boundary. Older rows stay NULL (not captured).
ALTER TABLE "SyncClanReadinessSnapshot" ADD COLUMN "compositionCapture" TEXT;
