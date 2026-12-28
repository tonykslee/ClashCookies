-- Tracked layout links: when a person last opened the link. Null until the first counted open.
ALTER TABLE "LayoutRecord" ADD COLUMN "lastOpenedAt" TIMESTAMP(3);
