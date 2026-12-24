import { Prisma } from "@prisma/client";
import { prisma } from "../../prisma";
import { normalizeTag } from "./core";

/**
 * War IDs come from one source: the `ClanWarHistory_warId_seq` sequence, skipping values already
 * stored. A live war reserves its ID
 * in `WarIdReservation` and keeps it when it is archived. Existing IDs are never rewritten.
 */

type WarIdDb = Prisma.TransactionClient | typeof prisma;

export type WarIdentity = { clanTag: string; warStartTime: Date };

/** Most candidates drawn per query, and most queries one allocation may make. */
const MAX_CANDIDATES = 1_000;
const MAX_ROUNDS = 200;

/**
 * Purpose: draw `count` values and return the first one that no table stores as a war ID.
 * Every column that can hold a war ID must be listed here.
 */
function firstFreeCandidate(count: number) {
  return Prisma.sql`
    WITH candidate AS MATERIALIZED (
      SELECT nextval('"ClanWarHistory_warId_seq"'::regclass)::int AS id
      FROM generate_series(1, ${count}::int)
    ),
    wanted AS MATERIALIZED (
      SELECT array_agg(id) AS ids, array_agg(id::text) AS texts FROM candidate
    ),
    occupied AS (
      SELECT "warId" AS id FROM "ClanWarHistory", wanted WHERE "warId" = ANY(ids)
      UNION ALL SELECT "warId" FROM "WarIdReservation", wanted WHERE "warId" = ANY(ids)
      UNION ALL SELECT "warId" FROM "CurrentWar", wanted WHERE "warId" = ANY(ids)
      UNION ALL SELECT "warId" FROM "WarAttacks", wanted WHERE "warId" = ANY(ids)
      UNION ALL SELECT "warId" FROM "WarEvent", wanted WHERE "warId" = ANY(ids)
      UNION ALL SELECT "warId" FROM "WarMailLifecycle", wanted WHERE "warId" = ANY(ids)
      UNION ALL SELECT "warId" FROM "WarPlanComplianceEvaluation", wanted WHERE "warId" = ANY(ids)
      UNION ALL SELECT "warId" FROM "FwaPoliceHandledViolation", wanted WHERE "warId" = ANY(ids)
      UNION ALL SELECT "sourceWarId" FROM "FwaTrackedClanWarRosterCurrent", wanted WHERE "sourceWarId" = ANY(ids)
      UNION ALL SELECT "warOwnerWarId" FROM "TodoPlayerSnapshot", wanted WHERE "warOwnerWarId" = ANY(ids)
      UNION ALL SELECT "warId"::int FROM "WarLookup", wanted WHERE "warId" = ANY(texts)
      UNION ALL SELECT "warId"::int FROM "ClanWarParticipation", wanted WHERE "warId" = ANY(texts)
      UNION ALL SELECT "warId"::int FROM "ClanPointsSync", wanted WHERE "warId" = ANY(texts)
      UNION ALL SELECT "warId"::int FROM "ClanPostedMessage", wanted WHERE "warId" = ANY(texts)
      UNION ALL SELECT "warId"::int FROM "RepWorkActivityEvent", wanted WHERE "warId" = ANY(texts)
      UNION ALL SELECT "warId"::int FROM "BlacklistMatchSample", wanted WHERE "warId" = ANY(texts)
    )
    SELECT MIN(id) AS "warId" FROM candidate
    WHERE NOT EXISTS (SELECT 1 FROM occupied WHERE occupied.id = candidate.id)
  `;
}

/**
 * Purpose: take a new war ID that nothing stores yet. IDs are identifiers only: their order means
 * nothing, so occupied ones are skipped wherever the counter happens to be, and no reconciliation
 * or counter advance is ever needed. Only `nextval` hands out candidates, so concurrent callers
 * never receive the same one.
 */
export async function nextWarId(db: WarIdDb = prisma): Promise<number> {
  let count = 1;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const rows = await db.$queryRaw<Array<{ warId: number | null }>>(firstFreeCandidate(count));
    const warId = rows[0]?.warId;
    if (warId != null) return Number(warId);
    // A run of occupied values is crossed in growing batches.
    count = Math.min(count * 10, MAX_CANDIDATES);
  }
  throw new Error("war_id_no_free_value");
}

/** Purpose: true when another war already owns this ID in the archive or holds its reservation. */
export async function isHeldByAnotherWar(
  db: WarIdDb,
  warId: number,
  war: WarIdentity,
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ held: boolean }>>(
    Prisma.sql`
      SELECT (
        EXISTS (SELECT 1 FROM "ClanWarHistory"
          WHERE "warId" = ${warId} AND NOT ("clanTag" = ${war.clanTag} AND "warStartTime" = ${war.warStartTime}))
        OR EXISTS (SELECT 1 FROM "WarIdReservation"
          WHERE "warId" = ${warId} AND NOT ("clanTag" = ${war.clanTag} AND "warStartTime" = ${war.warStartTime}))
        OR EXISTS (SELECT 1 FROM "WarLookup"
          WHERE "warId" = ${String(warId)} AND NOT ("clanTag" = ${war.clanTag} AND "startTime" = ${war.warStartTime}))
        OR EXISTS (SELECT 1 FROM "ClanWarParticipation"
          WHERE "warId" = ${String(warId)} AND NOT ("clanTag" = ${war.clanTag} AND "warStartTime" = ${war.warStartTime}))
        OR EXISTS (SELECT 1 FROM "CurrentWar" WHERE "warId" = ${warId} AND "clanTag" <> ${war.clanTag})
        OR EXISTS (SELECT 1 FROM "WarAttacks" WHERE "warId" = ${warId} AND "clanTag" <> ${war.clanTag})
      ) AS held
    `,
  );
  return rows[0]?.held === true;
}

async function findReservedWarId(db: WarIdDb, war: WarIdentity): Promise<number | null> {
  const row = await db.warIdReservation.findUnique({
    where: { clanTag_warStartTime: war },
    select: { warId: true },
  });
  return row?.warId ?? null;
}

/** Purpose: the ID this logical war already carries, from before it had a reservation. */
async function findRecordedWarId(db: WarIdDb, war: WarIdentity): Promise<number | null> {
  const current = await db.currentWar.findFirst({
    where: { clanTag: war.clanTag, startTime: war.warStartTime, warId: { not: null } },
    orderBy: { updatedAt: "desc" },
    select: { warId: true },
  });
  if (current?.warId) return current.warId;
  const attack = await db.warAttacks.findFirst({
    where: { clanTag: war.clanTag, warStartTime: war.warStartTime },
    select: { warId: true },
  });
  return attack?.warId || null;
}

/**
 * Purpose: return the one ID of a live war, reserving it on first use.
 * The primary key makes every concurrent caller read the same winning row. It must not run inside a
 * caller's transaction, where a concurrent reservation could stay invisible.
 */
export async function reserveWarId(input: WarIdentity): Promise<number> {
  const war = {
    clanTag: normalizeTag(input.clanTag),
    warStartTime: input.warStartTime,
  };
  const reserved = await findReservedWarId(prisma, war);
  if (reserved !== null) return reserved;

  let candidate = await findRecordedWarId(prisma, war);
  if (candidate !== null && (await isHeldByAnotherWar(prisma, candidate, war))) {
    console.warn(
      `[war-id] event=recorded_id_shared clan=${war.clanTag} war_start=${war.warStartTime.toISOString()} war_id=${candidate}`,
    );
    candidate = null;
  }
  // A second attempt only follows a recorded ID that another war reserved in the meantime.
  for (const proposed of [candidate, null]) {
    await prisma.warIdReservation.createMany({
      data: [{ ...war, warId: proposed ?? (await nextWarId()) }],
      skipDuplicates: true,
    });
    const winner = await findReservedWarId(prisma, war);
    if (winner !== null) return winner;
  }
  throw new Error("war_id_reservation_failed");
}

/**
 * Purpose: choose the ID a war is archived under. The archived row keeps its ID; otherwise the live
 * ID carries over unless another war already owns it.
 */
export async function resolveArchiveWarId(
  tx: Prisma.TransactionClient,
  input: WarIdentity & { opponentTag: string; liveWarId: number | null },
): Promise<number> {
  const war = { clanTag: input.clanTag, warStartTime: input.warStartTime };
  // Two processes archiving one war would insert the same explicit ID and collide on the primary
  // key, so the second waits and then reads the first one's row.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`war-archive:${war.clanTag}:${war.warStartTime.toISOString()}`}, 0))`;
  const archived = await tx.clanWarHistory.findUnique({
    where: {
      warStartTime_clanTag_opponentTag: { ...war, opponentTag: input.opponentTag },
    },
    select: { warId: true },
  });
  if (archived) return archived.warId;

  // The reservation is tried too: another war may hold the live ID while this war's own is free.
  const reserved = await findReservedWarId(tx, war);
  for (const candidate of new Set([input.liveWarId, reserved])) {
    if (candidate === null) continue;
    if (!(await isHeldByAnotherWar(tx, candidate, war))) return candidate;
    console.warn(
      `[war-id] event=live_id_not_preserved clan=${war.clanTag} war_start=${war.warStartTime.toISOString()} live_war_id=${candidate}`,
    );
  }
  return nextWarId(tx);
}
