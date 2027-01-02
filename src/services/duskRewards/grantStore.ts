/**
 * Purpose: the only state transitions of DuskRewardGrant. It moves no Duskits: callers run `activate` and
 * `fail` inside the DuskLedgerService `settle` or `release` hook whenever a hold belongs to the grant.
 */
import { DuskRewardGrant, DuskRewardGrantState, Prisma } from "@prisma/client";
import { prisma } from "../../prisma";
import { DuskGrantSource } from "./contracts";

const OPEN: DuskRewardGrantState[] = [DuskRewardGrantState.PENDING, DuskRewardGrantState.ACTIVE];
/** A fresh PENDING grant is left to its purchase for this long before the scheduler reads it. */
const PENDING_GRACE_MS = 5 * 60_000;
/** A claimed grant is not handed out again for this long, so a crashed pass is retried. */
const LEASE_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 24 * 60 * 60_000;

type Db = Prisma.TransactionClient;

export class DuskGrantTransitionError extends Error {}

export type DuskGrantInput = {
  guildId: string;
  discordUserId: string;
  sourceType: DuskGrantSource;
  sourceId: string;
  effectKey: string;
  roleId?: string | null;
  previousNickname?: string | null;
  appliedNickname?: string | null;
  durationSeconds?: number | null;
  priceDuskits?: number | null;
  configRevision?: number | null;
  reservationId?: string | null;
};

export async function createDuskGrant(db: Db, input: DuskGrantInput, now = new Date()): Promise<DuskRewardGrant> {
  // A nickname needs its text and hold; every other effect needs its role.
  const shaped = input.sourceType === "nickname"
    ? !input.roleId && Boolean(input.appliedNickname) && Boolean(input.reservationId)
    : Boolean(input.roleId);
  if (!shaped || (input.durationSeconds != null && input.durationSeconds <= 0)) {
    throw new DuskGrantTransitionError("The grant's effect is malformed.");
  }
  return db.duskRewardGrant.create({
    data: {
      ...input,
      openEffectKey: input.effectKey,
      createdAt: now,
      nextAttemptAt: new Date(now.getTime() + PENDING_GRACE_MS),
    },
  });
}

export function findOpenDuskGrant(
  input: { guildId: string; discordUserId: string; effectKey: string },
  db: Db = prisma,
): Promise<DuskRewardGrant | null> {
  return db.duskRewardGrant.findFirst({ where: { ...input, state: { in: OPEN } } });
}

export function listOpenDuskGrants(guildId: string, discordUserId: string, take = 25): Promise<DuskRewardGrant[]> {
  return prisma.duskRewardGrant.findMany({
    where: { guildId, discordUserId, state: { in: OPEN } },
    orderBy: { createdAt: "asc" },
    take,
  });
}

/** Members whose nickname Dusk holds, pending or active; automatic nickname sync must leave them alone. */
export async function listDuskNicknameHolds(guildId: string, discordUserIds?: readonly string[]): Promise<Set<string>> {
  const rows = await prisma.duskRewardGrant.findMany({
    where: {
      guildId,
      sourceType: "nickname",
      state: { in: OPEN },
      ...(discordUserIds ? { discordUserId: { in: [...discordUserIds] } } : {}),
    },
    select: { discordUserId: true },
  });
  return new Set(rows.map((row) => row.discordUserId));
}

/** Only the caller that gets `true` may ever send the Discord request for this grant. */
export async function claimDuskGrantAttempt(id: string, now = new Date()): Promise<boolean> {
  const claim = await prisma.duskRewardGrant.updateMany({
    where: { id, state: DuskRewardGrantState.PENDING, grantAttemptedAt: null },
    data: { grantAttemptedAt: now },
  });
  return claim.count === 1;
}

/** Records that Discord definitely refused the single request sent. */
export async function recordDuskGrantRejected(id: string, now = new Date()): Promise<void> {
  await prisma.duskRewardGrant.updateMany({
    where: { id, state: DuskRewardGrantState.PENDING, grantAttemptedAt: { not: null } },
    data: { grantRejectedAt: now },
  });
}

/** PENDING to ACTIVE after a verified read. A timed grant's expiry counts from this moment. */
export async function activateDuskGrant(db: Db, id: string, now = new Date()): Promise<void> {
  const grant = await db.duskRewardGrant.findUnique({ where: { id }, select: { durationSeconds: true } });
  const expiresAt = grant?.durationSeconds ? new Date(now.getTime() + grant.durationSeconds * 1000) : null;
  const updated = await db.duskRewardGrant.updateMany({
    where: { id, state: DuskRewardGrantState.PENDING },
    data: { state: DuskRewardGrantState.ACTIVE, activatedAt: now, expiresAt, nextAttemptAt: expiresAt, attempts: 0, lastProblem: null },
  });
  if (updated.count !== 1) throw new DuskGrantTransitionError("The grant is no longer pending.");
}

/** Why an effect certainly did not happen: nothing was sent, or Discord refused what was sent. */
export type DuskNonDeliveryProof = "never_attempted" | "rejected";

/** PENDING to FAILED. The proof is re-checked by the write, where a competing grant claim cannot slip in. */
export async function failDuskGrant(db: Db, id: string, proof: DuskNonDeliveryProof, reason: string, now = new Date()): Promise<void> {
  const updated = await db.duskRewardGrant.updateMany({
    where: {
      id,
      state: DuskRewardGrantState.PENDING,
      ...(proof === "rejected" ? { grantRejectedAt: { not: null } } : { grantAttemptedAt: null }),
    },
    data: { state: DuskRewardGrantState.FAILED, openEffectKey: null, endedAt: now, endReason: reason.slice(0, 500), nextAttemptAt: null },
  });
  if (updated.count !== 1) throw new DuskGrantTransitionError("Non-delivery is not proven.");
}

/** ACTIVE to an ended state, after the caller verified what Discord shows. */
export async function endDuskGrant(input: {
  id: string;
  outcome: "EXPIRED" | "CONSUMED" | "REVOKED";
  reason: string;
  endedByUserId?: string | null;
  now?: Date;
}): Promise<boolean> {
  const updated = await prisma.duskRewardGrant.updateMany({
    where: { id: input.id, state: DuskRewardGrantState.ACTIVE },
    data: {
      state: input.outcome,
      openEffectKey: null,
      endedAt: input.now ?? new Date(),
      endReason: input.reason.slice(0, 500),
      endedByUserId: input.endedByUserId ?? null,
      nextAttemptAt: null,
    },
  });
  return updated.count === 1;
}

/**
 * Records why an open grant could not be finished and when to look again, doubling up to one day. Pass the
 * state the caller saw: a grant that moved on meanwhile keeps the schedule its new state set.
 */
export async function deferDuskGrant(
  id: string,
  problem: string,
  now = new Date(),
  seen?: DuskRewardGrantState,
): Promise<void> {
  const grant = await prisma.duskRewardGrant.findUnique({ where: { id }, select: { attempts: true } });
  if (!grant) return;
  const delay = Math.min(60_000 * 2 ** Math.min(grant.attempts, 20), MAX_BACKOFF_MS);
  await prisma.duskRewardGrant.updateMany({
    where: { id, state: seen ?? { in: OPEN } },
    data: { attempts: { increment: 1 }, lastProblem: problem.slice(0, 200), nextAttemptAt: new Date(now.getTime() + delay) },
  });
}

/** Claims due grants for one pass; each is leased, so two passes never work on one grant. */
export async function claimDueDuskGrants(now = new Date(), take = 25): Promise<DuskRewardGrant[]> {
  const due = await prisma.duskRewardGrant.findMany({
    where: { state: { in: OPEN }, nextAttemptAt: { lte: now } },
    orderBy: { nextAttemptAt: "asc" },
    take,
  });
  const claimed: DuskRewardGrant[] = [];
  for (const grant of due) {
    const lease = await prisma.duskRewardGrant.updateMany({
      where: { id: grant.id, state: grant.state, nextAttemptAt: grant.nextAttemptAt },
      data: { nextAttemptAt: new Date(now.getTime() + LEASE_MS) },
    });
    if (lease.count === 1) claimed.push(grant);
  }
  return claimed;
}
