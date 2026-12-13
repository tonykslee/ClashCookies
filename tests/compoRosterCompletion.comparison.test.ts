/**
 * Bounded comparison of the completion planner with the legacy Best Fit on synthetic rosters. The planner sees one half
 * of the reference population; both methods are judged by the similar-core score against the other half. It shows
 * behavior of the two methods on that score, not better matchmaking. Set COMPO_COMPLETION_REPORT=1 to print the table.
 */
import { describe, expect, it } from "vitest";
import { projectCompoActualStateView } from "../src/helper/compoActualStateView";
import { LEGACY_COMPO_CALCULATION_PROFILE, type CompoProjectionReference } from "../src/helper/compoCalculationProfile";
import { createCompoRosterCompletionPlanner } from "../src/helper/compoRosterCompletion";
import { createCompoRosterScorer, type CompoReferenceRoster } from "../src/helper/compoRosterScoring";
import { classifyCompoWeight, COMPO_WEIGHT_SCHEME_V1 } from "../src/helper/compoWeightScheme";
import type { CompoWarBucketCounts } from "../src/helper/compoWarBucketCounts";
import { referencePopulation, seededRandom, syntheticRosters } from "./helpers/compoCompletionFixture";

const all = syntheticRosters(421, 11);
const planning = all.filter((_, index) => index % 2 === 0);
const judging = all.filter((_, index) => index % 2 === 1);
const subjects = syntheticRosters(12, 2026);

const planner = createCompoRosterCompletionPlanner(referencePopulation(planning));
const judge = createCompoRosterScorer(referencePopulation(judging));

function bucketCounts(weights: readonly number[]): CompoWarBucketCounts {
  const counts = Object.fromEntries(COMPO_WEIGHT_SCHEME_V1.bands.map((band) => [band.bucket, 0]));
  for (const weight of weights) counts[classifyCompoWeight(COMPO_WEIGHT_SCHEME_V1, weight)!]! += 1;
  return counts as CompoWarBucketCounts;
}

/** Legacy 100k bands built from the planning half, as mean bucket counts rounded to 50. */
function legacyReferences(rosters: readonly CompoReferenceRoster[]): CompoProjectionReference[] {
  const bands = new Map<number, CompoWarBucketCounts[]>();
  for (const roster of rosters) {
    const band = Math.floor(roster.weights.reduce((sum, weight) => sum + weight, 0) / 100_000) * 100_000;
    bands.set(band, [...(bands.get(band) ?? []), bucketCounts(roster.weights)]);
  }
  const lowest = Math.min(...bands.keys());
  const highest = Math.max(...bands.keys());
  return [...bands].map(([minimum, counts]) => {
    const mean = (...ids: (keyof CompoWarBucketCounts)[]) =>
      counts.reduce((sum, entry) => sum + ids.reduce((part, id) => part + entry[id], 0), 0) / counts.length;
    const values = [
      mean("TH18"), mean("TH17"), mean("TH16"), mean("TH15"), mean("TH14"), mean("TH13"), mean("TH12"), mean("TH11"),
      mean("TH10", "TH9", "TH8_OR_LOWER"),
    ];
    const rounded = values.map(Math.floor);
    const order = values.map((value, index) => index).sort((l, r) => (values[r]! % 1) - (values[l]! % 1));
    for (let index = 0; rounded.reduce((sum, value) => sum + value, 0) < 50; index += 1) rounded[order[index]!]! += 1;
    const [th18Count, th17Count, th16Count, th15Count, th14Count, th13Count, th12Count, th11Count, th10OrLowerCount] = rounded;
    return {
      // Catch-all end bands, as the legacy HeatMapRef table has.
      weightMinInclusive: minimum === lowest ? 0 : minimum,
      weightMaxInclusive: minimum === highest ? Number.MAX_SAFE_INTEGER : minimum + 99_999,
      th18Count, th17Count, th16Count, th15Count, th14Count, th13Count, th12Count, th11Count, th10OrLowerCount,
    } as CompoProjectionReference;
  });
}

const legacy = legacyReferences(planning);

/** The accounts the legacy Best Fit view would add, at the representative weights it uses; null when it cannot. */
function legacyBestFit(held: readonly number[]): number[] | null {
  const counts = bucketCounts(held);
  const resolvedTotalWeight = held.reduce((sum, weight) => sum + weight, 0);
  const projection = projectCompoActualStateView({
    view: "best",
    base: { resolvedTotalWeight, unresolvedWeightCount: 0, memberCount: held.length, bucketCounts: counts },
    heatMapRefs: legacy,
  });
  if (projection.targetStatus !== "supported" || !projection.calculationCounts) return null;
  const fixed: number[] = [];
  let lowCount = 0;
  for (const bucket of LEGACY_COMPO_CALCULATION_PROFILE.buckets) {
    const before = bucket.sourceBucketIds.reduce((sum, id) => sum + counts[id as keyof CompoWarBucketCounts], 0);
    const added = Math.max(0, (projection.calculationCounts[bucket.id] ?? 0) - before);
    const representative = bucket.representativeWeight;
    if (representative.kind === "fixed") fixed.push(...Array<number>(added).fill(representative.value));
    else lowCount += added;
  }
  const low = projection.totalWeight - resolvedTotalWeight - fixed.reduce((sum, weight) => sum + weight, 0);
  const added = [...fixed, ...Array<number>(lowCount).fill(lowCount > 0 ? Math.round(low / lowCount) : 0)];
  return added.length === 50 - held.length ? added : null;
}

function remove(weights: readonly number[], count: number, departure: "strongest" | "weakest" | "random", seed: number) {
  if (departure === "strongest") return weights.slice(count);
  if (departure === "weakest") return weights.slice(0, weights.length - count);
  const random = seededRandom(seed);
  const held = [...weights];
  for (let index = 0; index < count; index += 1) held.splice(Math.floor(random() * held.length), 1);
  return held;
}

const members = (weights: readonly number[]) => weights.map((weight, index) => ({ playerTag: `#M${index}`, weight }));

function judged(weights: readonly number[]): number {
  const result = judge.evaluate(members(weights));
  if (result.status !== "SCORED") throw new Error(result.reason);
  return result.score;
}

function bestRecruits(held: readonly number[]): number[] {
  const result = planner.plan({ clanTag: "#MINE", membership: "confirmed", members: members(held) });
  if (result.status !== "PLANNED") throw new Error(result.reason);
  return [...result.scenarios[0]!.plans[0]!.recruitWeights];
}

const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

describe("completion planner against legacy Best Fit", () => {
  const cells = [5, 10, 20, 30].flatMap((removed) =>
    (["strongest", "weakest", "random"] as const).map((departure) => ({ removed, departure })),
  );
  const rows = cells.map(({ removed, departure }) => {
    const outcomes = subjects.map((subject, index) => {
      const held = remove(subject.weights, removed, departure, index + 1);
      const added = bestRecruits(held);
      const old = legacyBestFit(held);
      return {
        original: judged(subject.weights),
        planned: judged([...held, ...added]),
        plannedCount: added.length,
        legacy: old ? judged([...held, ...old]) : null,
      };
    });
    const comparable = outcomes.filter((outcome) => outcome.legacy !== null);
    return {
      removed,
      departure,
      original: mean(outcomes.map((o) => o.original)),
      planner: mean(outcomes.map((o) => o.planned)),
      plannerOnComparable: comparable.length ? mean(comparable.map((o) => o.planned)) : null,
      legacy: comparable.length ? mean(comparable.map((o) => o.legacy!)) : null,
      legacyFeasible: comparable.length,
      plannerFeasible: outcomes.filter((o) => o.plannedCount === removed).length,
    };
  });
  if (process.env.COMPO_COMPLETION_REPORT) console.table(rows);

  it("always finds a full 50-account completion", () => {
    for (const row of rows) expect(row.plannerFeasible).toBe(subjects.length);
  });

  it("scores at least as well as legacy Best Fit on average for near-sync rosters", () => {
    const nearSync = rows.filter((row) => row.removed <= 10 && row.legacy !== null);
    expect(nearSync.length).toBeGreaterThan(0);
    for (const row of nearSync) expect(row.plannerOnComparable!).toBeGreaterThanOrEqual(row.legacy!);
  });

  it("keeps most of its advice when one more member leaves", () => {
    const overlaps = subjects.map((subject, index) => {
      const held = remove(subject.weights, 8, "random", index + 1);
      const before = bucketCounts(bestRecruits(held));
      const after = bucketCounts(bestRecruits(held.slice(1)));
      const shared = COMPO_WEIGHT_SCHEME_V1.bands.reduce((sum, band) => {
        const id = band.bucket as keyof CompoWarBucketCounts;
        return sum + Math.min(before[id], after[id]);
      }, 0);
      return shared / 8;
    });
    if (process.env.COMPO_COMPLETION_REPORT) console.log("stability", mean(overlaps));
    expect(mean(overlaps)).toBeGreaterThanOrEqual(0.6);
  });

  it("plans a 421-roster population within an interactive budget", () => {
    const full = createCompoRosterCompletionPlanner(referencePopulation(all));
    const timed = (count: number) => {
      const started = performance.now();
      full.plan({ clanTag: "#MINE", membership: "confirmed", members: members(subjects[0]!.weights.slice(0, count)) });
      return performance.now() - started;
    };
    const elapsed = [50, 45, 35, 20].map((count) => ({ members: count, ms: Math.round(timed(count)) }));
    if (process.env.COMPO_COMPLETION_REPORT) console.table(elapsed);
    for (const entry of elapsed) expect(entry.ms).toBeLessThan(5_000);
  });
});
