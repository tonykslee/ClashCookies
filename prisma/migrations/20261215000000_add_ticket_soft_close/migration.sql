-- Reversible ticket close: one new lifecycle state and nullable bookkeeping columns. Existing tickets are untouched.
ALTER TYPE "TicketStatus" ADD VALUE IF NOT EXISTS 'SOFT_CLOSED' AFTER 'OPEN';

ALTER TABLE "Ticket" ADD COLUMN "softClosedAt" TIMESTAMP(3),
ADD COLUMN "softClosedByUserId" TEXT,
ADD COLUMN "softAccessVerifiedAt" TIMESTAMP(3),
ADD COLUMN "softCloseNoticeMessageId" TEXT,
ADD COLUMN "reopenRequestedAt" TIMESTAMP(3),
ADD COLUMN "reopenRequestedByUserId" TEXT,
ADD COLUMN "controlsRestorePendingAt" TIMESTAMP(3);
