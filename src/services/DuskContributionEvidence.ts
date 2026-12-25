import { Prisma } from "@prisma/client";

import { normalizeClashTagWithHash } from "../helper/clashTag";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import {
  DUSK_EARNING_WEEK_MS,
  duskEarningWeekStart,
  findEffectiveDuskEarningProgram,
  isDuskEarningRuntime,
} from "./DuskEarningPolicy";
import { resolveVerifiedOwner } from "./PlayerLinkOwnershipService";
import { withDuskEarningCaptureAdmission } from "./DuskEarningRuntimeControl";

const MAX_CONTRIBUTION_ROWS = 20_000;
/** A member is offered contribution quests after being observed in one of these weeks before the quest week. */
const HISTORY_MS = 2 * DUSK_EARNING_WEEK_MS;

/** One live player read by the activity poll. A counter the API did not return is null, never zero. */
export type ContributionObservation = {
  playerTag: string;
  clanTag: string;
  donations?: number | null;
  donationsReceived?: number | null;
  /** Lifetime Capital Gold contributed (`clanCapitalContributions`). */
  capitalContributionsTotal?: number | null;
  observedAt: Date;
};

/** One member's observed contributions in one week. */
export type ContributionQuestEvidence = {
  identityId: string;
  weekStart: Date;
  /** Troop space donated by verified accounts minus that received by any linked account. */
  netDonations: { at: Date; net: number } | null;
  /** Capital Gold each verified account contributed; accounts are never added together. */
  capitalContributed: Array<{ at: Date; contributed: number }>;
};

type ContributionRow = Awaited<ReturnType<typeof prisma.duskContributionWeek.findMany>>[number];

function counter(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
}

const timestamp = (at: Date) => Prisma.sql`(${at.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * Purpose: keep, per account, clan and week, how much each counter grew between consecutive observations.
 * The API only holds current values, so this history cannot be recovered later. Growth is counted only
 * from a known earlier value: a week's first observation is a baseline, and a donation counter that went
 * back (season reset, clan change) starts over. Replayed or late observations are ignored. Never rejects.
 */
export async function recordContributionObservations(input: {
  guildId: string;
  observations: readonly ContributionObservation[];
}): Promise<void> {
  const { guildId } = input;
  try {
    if (!isDuskEarningRuntime() || !(await findEffectiveDuskEarningProgram(guildId))) return;
    // One statement cannot update a row twice, so only the latest read of an account and week is kept.
    await withDuskEarningCaptureAdmission({
      guildId,
      write: async (db, status) => {
        const cutoff = status.effectiveStartsAt ? Date.parse(status.effectiveStartsAt) : Number.NEGATIVE_INFINITY;
        const cutoffSql = Number.isFinite(cutoff)
          ? Prisma.sql`(${status.effectiveStartsAt!}::timestamptz AT TIME ZONE 'UTC')`
          : Prisma.sql`NULL::timestamp`;
        const rows = new Map<string, Prisma.Sql>();
        for (const observation of [...input.observations].sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime())) {
          if (observation.observedAt.getTime() < cutoff) continue;
          const playerTag = normalizeClashTagWithHash(observation.playerTag);
          const clanTag = normalizeClashTagWithHash(observation.clanTag);
          if (!playerTag || !clanTag) continue;
          const weekStart = duskEarningWeekStart(observation.observedAt);
          rows.set(
            `${playerTag}|${clanTag}|${weekStart.getTime()}`,
            Prisma.sql`(${guildId}, ${playerTag}, ${clanTag}, ${timestamp(weekStart)},
              ${counter(observation.donations)}::int, ${counter(observation.donationsReceived)}::int,
              ${counter(observation.capitalContributionsTotal)}::int,
              ${timestamp(observation.observedAt)}, ${timestamp(observation.observedAt)})`,
          );
        }
        if (rows.size === 0) return;
        await db.$executeRaw`
      INSERT INTO "DuskContributionWeek" AS kept
        ("guildId", "playerTag", "clanTag", "weekStart", "lastDonated", "lastReceived", "lastCapitalTotal",
         "firstObservedAt", "lastObservedAt")
      VALUES ${Prisma.join([...rows.values()])}
      ON CONFLICT ("guildId", "playerTag", "clanTag", "weekStart") DO UPDATE SET
        "donated" = kept."donated" + CASE
          WHEN (${cutoffSql} IS NULL OR kept."lastObservedAt" >= ${cutoffSql})
            AND EXCLUDED."lastDonated" >= kept."lastDonated" AND EXCLUDED."lastReceived" >= kept."lastReceived"
          THEN EXCLUDED."lastDonated" - kept."lastDonated" ELSE 0 END,
        "received" = kept."received" + CASE
          WHEN (${cutoffSql} IS NULL OR kept."lastObservedAt" >= ${cutoffSql})
            AND EXCLUDED."lastDonated" >= kept."lastDonated" AND EXCLUDED."lastReceived" >= kept."lastReceived"
          THEN EXCLUDED."lastReceived" - kept."lastReceived" ELSE 0 END,
        "capitalContributed" = kept."capitalContributed" + CASE
          WHEN (${cutoffSql} IS NULL OR kept."lastObservedAt" >= ${cutoffSql})
            AND EXCLUDED."lastCapitalTotal" >= kept."lastCapitalTotal"
          THEN EXCLUDED."lastCapitalTotal" - kept."lastCapitalTotal" ELSE 0 END,
        "lastDonated" = EXCLUDED."lastDonated",
        "lastReceived" = EXCLUDED."lastReceived",
        "lastCapitalTotal" = EXCLUDED."lastCapitalTotal",
        "lastObservedAt" = EXCLUDED."lastObservedAt"
      WHERE EXCLUDED."lastObservedAt" > kept."lastObservedAt"`;
      },
    });
  } catch (error) {
    console.error(`[dusk] contribution capture failed guild=${guildId}: ${formatError(error)}`);
  }
}

async function loadRows(where: Prisma.DuskContributionWeekWhereInput): Promise<ContributionRow[]> {
  const rows = await prisma.duskContributionWeek.findMany({
    where,
    orderBy: [{ weekStart: "asc" }, { playerTag: "asc" }, { clanTag: "asc" }],
    take: MAX_CONTRIBUTION_ROWS + 1,
  });
  if (rows.length > MAX_CONTRIBUTION_ROWS) throw new Error("Dusk contribution evidence exceeds its bounded row limit.");
  return rows;
}

/** Rows whose account had one proven owner for the whole observed span. */
async function ownedRows(rows: ContributionRow[]): Promise<Array<{ row: ContributionRow; identityId: string }>> {
  if (rows.length === 0) return [];
  const proven = new Set(
    (
      await prisma.playerLinkOwnershipEvent.findMany({
        where: { playerTag: { in: [...new Set(rows.map((row) => row.playerTag))] }, ownerProven: true },
        select: { playerTag: true },
        distinct: ["playerTag"],
      })
    ).map((event) => event.playerTag),
  );
  const owned: Array<{ row: ContributionRow; identityId: string }> = [];
  for (const row of rows) {
    if (!proven.has(row.playerTag)) continue;
    const owner = await resolveVerifiedOwner({
      playerTag: row.playerTag,
      from: row.firstObservedAt,
      to: row.lastObservedAt,
    });
    if (owner.status === "KNOWN") owned.push({ row, identityId: owner.identityId });
  }
  return owned;
}

/** Every account currently linked to each identity, verified or not. */
async function linkedTags(identityIds: readonly string[]): Promise<Map<string, Set<string>>> {
  const bindings = await prisma.duskIdentityBinding.findMany({
    where: { identityId: { in: [...identityIds] } },
    select: { identityId: true, discordUserId: true },
  });
  const links = await prisma.playerLink.findMany({
    where: { discordUserId: { in: bindings.map((binding) => binding.discordUserId) } },
    select: { discordUserId: true, playerTag: true },
  });
  return new Map(
    bindings.map((binding) => [
      binding.identityId,
      new Set(links.filter((link) => link.discordUserId === binding.discordUserId).map((link) => link.playerTag)),
    ]),
  );
}

/** Purpose: members with verified accounts observed in the weeks before `weekStart`, which no longer change. */
export async function loadContributionEligibleIdentities(input: {
  guildId: string;
  weekStart: Date;
  playerTags: readonly string[];
}): Promise<Set<string>> {
  const owned = await ownedRows(
    await loadRows({
      guildId: input.guildId,
      weekStart: { gte: new Date(input.weekStart.getTime() - HISTORY_MS), lt: input.weekStart },
      playerTag: { in: input.playerTags.map(normalizeClashTagWithHash) },
    }),
  );
  return new Set(owned.map((entry) => entry.identityId));
}

/** Purpose: observed contributions for weeks starting in `[from, to)`. */
export async function loadContributionQuestEvidence(input: {
  guildId: string;
  from: Date;
  to: Date;
  playerTags?: readonly string[];
}): Promise<ContributionQuestEvidence[]> {
  const rows = await loadRows({
    guildId: input.guildId,
    weekStart: { gte: duskEarningWeekStart(input.from), lt: input.to },
    ...(input.playerTags ? { playerTag: { in: [...input.playerTags] } } : {}),
  });
  // Rows first observed before `from` may hold growth from before the program started, so they earn nothing.
  // Troops they received still count against the member.
  const owned = await ownedRows(
    rows.filter((row) => row.firstObservedAt >= input.from && (row.donated > 0 || row.capitalContributed > 0)),
  );
  if (owned.length === 0) return [];
  const linked = await linkedTags([...new Set(owned.map((entry) => entry.identityId))]);

  const members = new Map<string, { identityId: string; weekStart: Date; rows: ContributionRow[] }>();
  for (const { row, identityId } of owned) {
    const key = `${identityId}|${row.weekStart.toISOString()}`;
    const member = members.get(key) ?? { identityId, weekStart: row.weekStart, rows: [] };
    member.rows.push(row);
    members.set(key, member);
  }

  return [...members.values()].map(({ identityId, weekStart, rows: verified }) => {
    const tags = linked.get(identityId) ?? new Set<string>();
    const received = rows
      .filter((row) => row.weekStart.getTime() === weekStart.getTime() && tags.has(row.playerTag))
      .reduce((total, row) => total + row.received, 0);
    const at = new Date(Math.max(...verified.map((row) => row.lastObservedAt.getTime())));
    const contributed = new Map<string, { at: Date; contributed: number }>();
    for (const row of verified) {
      const account = contributed.get(row.playerTag) ?? { at: row.lastObservedAt, contributed: 0 };
      contributed.set(row.playerTag, {
        at: row.lastObservedAt > account.at ? row.lastObservedAt : account.at,
        contributed: account.contributed + row.capitalContributed,
      });
    }
    return {
      identityId,
      weekStart,
      netDonations: { at, net: verified.reduce((total, row) => total + row.donated, 0) - received },
      capitalContributed: [...contributed.values()],
    };
  });
}
