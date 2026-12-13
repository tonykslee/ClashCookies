import { classifyCompoWeight, ACTIVE_COMPO_WEIGHT_SCHEME, type CompoWeightScheme } from "../../src/helper/compoWeightScheme";
import type { CompoOperationalReference } from "../../src/services/CompoOperationalReferenceService";
import { referencePopulation } from "./compoCompletionFixture";

/** One synthetic roster shape, 180k down to 131k in 1k steps, so the effect of any change is easy to reason about. */
export const LADDER: readonly number[] = Array.from({ length: 50 }, (_, rank) => 180_000 - rank * 1_000);

export function ladderReference(
  options: { weights?: readonly number[]; scheme?: CompoWeightScheme; rosters?: number } = {},
): CompoOperationalReference {
  const weights = options.weights ?? LADDER;
  return {
    status: "ELIGIBLE",
    ageDays: 2,
    population: referencePopulation(
      Array.from({ length: options.rosters ?? 10 }, (_, index) => ({ clanTag: `#REF${index}`, weights })),
      options.scheme ? { scheme: options.scheme } : {},
    ),
  };
}

export type FixtureMember = {
  weight: number | null;
  playerTag?: string;
  playerName?: string;
  townHall?: number;
  source?: "member" | "catalog" | "defer" | "current" | "war" | null;
};

/** A distinct, syntactically valid player tag per index. */
export function fixtureTag(index: number): string {
  const digits = "0289PYLQGR";
  return `#Q${[...String(index).padStart(3, "0")].map((digit) => digits[Number(digit)]).join("")}`;
}

/** One persisted ACTUAL clan context. */
export function fixtureClan(
  clanTag: string,
  clanName: string,
  members: ReadonlyArray<number | null | FixtureMember>,
  options: { coverage?: string; shortName?: string | null } = {},
) {
  const rows = members.map((entry, index) => {
    const member: FixtureMember = typeof entry === "object" && entry !== null ? entry : { weight: entry };
    const bucket = member.weight === null ? null : classifyCompoWeight(ACTIVE_COMPO_WEIGHT_SCHEME, member.weight);
    return {
      clanTag,
      playerTag: member.playerTag ?? fixtureTag(index),
      playerName: member.playerName ?? `${clanName} ${index + 1}`,
      townHall: member.townHall ?? null,
      resolvedWeight: member.weight,
      resolvedBucket: bucket,
      resolvedWeightSource: member.weight === null ? null : (member.source ?? "member"),
    };
  });
  const bucketCounts: Record<string, number> = {};
  for (const row of rows) {
    if (row.resolvedBucket) bucketCounts[row.resolvedBucket] = (bucketCounts[row.resolvedBucket] ?? 0) + 1;
  }
  return {
    clanTag,
    clanName,
    shortName: options.shortName ?? null,
    base: {
      memberCount: rows.length,
      bucketCounts,
      rosterCoverage: options.coverage ?? "complete",
      rosterObservedAt: new Date("2026-12-12T00:00:00.000Z"),
    },
    members: rows,
  };
}

export function fixtureContext(clans: ReturnType<typeof fixtureClan>[]): any {
  return {
    trackedClanTags: clans.map((clan) => clan.clanTag),
    renderableClanTags: clans.map((clan) => clan.clanTag),
    latestSourceSyncedAt: new Date("2026-12-12T00:00:00.000Z"),
    heatMapRefs: [],
    clans,
  };
}
