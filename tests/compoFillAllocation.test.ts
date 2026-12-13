import { describe, expect, it } from "vitest";
import {
  allocateCompoFill,
  type CompoFillAllocation,
  type CompoFillClanInput,
  type CompoFillerInput,
} from "../src/helper/compoFillAllocation";
import {
  COMPO_WEIGHT_SCHEME_V1,
  createCompoWeightScheme,
  type CompoWeightScheme,
} from "../src/helper/compoWeightScheme";
import { referencePopulation, seededRandom, syntheticRoster, syntheticRosters } from "./helpers/compoCompletionFixture";

/** Reference shape: 180k down to 131k in 1k steps, so a missing weight is an exact, visible need. */
const LADDER = Array.from({ length: 50 }, (_, rank) => 180_000 - rank * 1_000);

const population = (weights: readonly number[] = LADDER, scheme?: CompoWeightScheme) =>
  referencePopulation(
    Array.from({ length: 10 }, (_, index) => ({ clanTag: `#REF${index}`, weights })),
    scheme ? { scheme } : {},
  );

const without = (...weights: number[]) => LADDER.filter((weight) => !weights.includes(weight));

function clan(
  name: string,
  weights: ReadonlyArray<number | null>,
  options: Partial<CompoFillClanInput> & { membership?: "confirmed" | "stale"; fallback?: Record<string, number> } = {},
): CompoFillClanInput {
  const { membership, fallback, ...rest } = options;
  return {
    clanTag: `#${name}`,
    clanName: name,
    shortName: null,
    completion: {
      clanTag: `#${name}`,
      membership: membership ?? "confirmed",
      members: weights.map((weight, index) => ({ playerTag: `#${name}-${index}`, weight })),
      fallbackWeights: fallback,
    },
    ...rest,
  };
}

function filler(tag: string, weight: number | null, overrides: Partial<CompoFillerInput> = {}): CompoFillerInput {
  return {
    playerTag: `#${tag}`,
    playerName: tag,
    weight,
    weightBasis: "evidence",
    clanState: "no_clan",
    clanTag: null,
    clanName: null,
    ...overrides,
  };
}

/** A filler that is a current member of a tracked clan. */
function trackedFiller(source: CompoFillClanInput, weight: number, overrides: Partial<CompoFillerInput> = {}) {
  const member = source.completion.members.find((entry) => entry.weight === weight)!;
  return filler(member.playerTag.slice(1), weight, {
    clanState: "known",
    clanTag: source.clanTag,
    clanName: source.clanName,
    ...overrides,
  });
}

const allocate = (clans: CompoFillClanInput[], fillers: CompoFillerInput[], extra: object = {}) =>
  allocateCompoFill({ population: population(), clans, fillers, ...extra });

const moveList = (result: CompoFillAllocation) =>
  result.moves.map((move) => `${move.playerTag}>${move.destinationClanTag}`);
const summary = (result: CompoFillAllocation, tag: string) => result.clans.find((entry) => entry.clanTag === tag)!;
const reasons = (result: CompoFillAllocation) =>
  Object.fromEntries(result.unavailable.map((entry) => [entry.playerTag, entry.reason]));

describe("compo fill allocation: completion and composition", () => {
  it("completes the most clans first when fillers are insufficient", async () => {
    const result = await allocate(
      [clan("A", without(175_000, 165_000, 155_000)), clan("B", without(145_000))],
      [filler("P1", 165_000), filler("P2", 145_000)],
    );
    expect(summary(result, "#B").plannedMemberCount).toBe(50);
    expect(summary(result, "#A")).toMatchObject({ plannedMemberCount: 48, remainingSlots: 2 });
    expect(result.moves).toHaveLength(2);
    expect(summary(result, "#A").stillNeeded.reduce((sum, recruit) => sum + recruit.count, 0)).toBe(2);
  });

  it("gives competing destinations the filler that fits each of them", async () => {
    const clans = [clan("A", without(175_000)), clan("B", without(135_000))];
    const both = await allocate(clans, [filler("LOW", 135_000), filler("HIGH", 175_000)]);
    expect(moveList(both).sort()).toEqual(["#HIGH>#A", "#LOW>#B"]);
    // With one filler and equal vacancies, composition decides which clan is completed, not its name.
    const one = await allocate(clans, [filler("LOW", 135_000)]);
    expect(moveList(one)).toEqual(["#LOW>#B"]);
  });

  it("fills simultaneous vacancies with the exact weights and leaves the surplus unused", async () => {
    const missing = [176_000, 168_000, 160_000, 152_000, 144_000];
    const result = await allocate(
      [clan("A", without(...missing))],
      [...missing.map((weight, index) => filler(`P${index}`, weight)), filler("EXTRA", 60_000)],
    );
    expect(summary(result, "#A")).toMatchObject({ remainingSlots: 0, afterScore: 1, stillNeeded: [] });
    expect(result.unused.map((entry) => entry.playerTag)).toEqual(["#EXTRA"]);
  });

  it("never plans into a full, stale or unscorable clan", async () => {
    const result = await allocate(
      [
        clan("FULL", LADDER),
        clan("STALE", without(175_000), { membership: "stale" }),
        clan("UNKNOWN", [...without(175_000, 165_000), null]),
      ],
      [filler("P1", 175_000)],
    );
    expect(result.moves).toEqual([]);
    expect(summary(result, "#STALE")).toMatchObject({
      vacancyCount: null,
      remainingSlots: null,
      notComparableReason: "membership_unconfirmed",
    });
    expect(summary(result, "#UNKNOWN")).toMatchObject({ remainingSlots: 1, notComparableReason: "unknown_weight" });
  });

  it("is deterministic regardless of input order", async () => {
    const clans = [clan("A", without(175_000, 140_000)), clan("B", without(165_000, 133_000))];
    const fillers = [175_000, 165_000, 150_000, 140_000, 133_000].map((weight, index) => filler(`P${index}`, weight));
    const first = await allocate(clans, fillers);
    const second = await allocate([...clans].reverse(), [...fillers].reverse());
    expect(second.moves).toEqual(first.moves);
  });
});

describe("compo fill allocation: tracked transfers", () => {
  // SRC holds a second 175k account where a 145k one belongs; DST is missing a 175k account.
  const source = () => clan("SRC", [...without(145_000), 175_000]);
  const destination = () => clan("DST", without(175_000));

  it("moves a tracked account only as an ordered pair with its backfill", async () => {
    const src = source();
    const result = await allocate([src, destination()], [trackedFiller(src, 175_000), filler("BACK", 145_000)]);
    expect(result.moves).toHaveLength(2);
    const [transfer, backfill] = result.moves;
    expect(transfer).toMatchObject({
      destinationClanTag: "#DST",
      sourceClanTag: "#SRC",
      weight: 175_000,
      coordination: { role: "transfer", partnerSequence: backfill!.sequence },
    });
    expect(backfill).toMatchObject({
      destinationClanTag: "#SRC",
      sourceClanTag: null,
      playerTag: "#BACK",
      coordination: { role: "backfill", partnerSequence: transfer!.sequence },
    });
    for (const tag of ["#SRC", "#DST"]) {
      expect(summary(result, tag).plannedMemberCount).toBe(50);
      expect(summary(result, tag).afterScore).toBe(1);
    }
    expect(result.unused).toEqual([]);
    expect(result.unavailable).toEqual([]);
  });

  it("never opens a vacancy when there is no backfill", async () => {
    const src = source();
    const result = await allocate([src, destination()], [trackedFiller(src, 175_000)]);
    expect(result.moves).toEqual([]);
    expect(reasons(result)).toEqual({ ["#SRC-5"]: "transfer_needs_backfill" });
    expect(summary(result, "#DST").remainingSlots).toBe(1);
  });

  it("does not transfer when the outside filler already fits", async () => {
    const src = source();
    const result = await allocate([src, destination()], [trackedFiller(src, 175_000), filler("BACK", 175_000)]);
    expect(moveList(result)).toEqual(["#BACK>#DST"]);
    expect(reasons(result)).toEqual({ ["#SRC-5"]: "transfer_not_beneficial" });
  });

  it("does not report a comparison problem when no clan has a vacancy", async () => {
    const src = source();
    const result = await allocateCompoFill({ population: null, clans: [src], fillers: [trackedFiller(src, 175_000)] });
    expect(reasons(result)).toEqual({ ["#SRC-5"]: "transfer_not_beneficial" });
  });

  it("does not take an account out of a clan scored on fallback weights", async () => {
    const weights = [...without(145_000), 175_000];
    const src = clan("SRC", weights.map((weight, index) => (index === 0 ? null : weight)), {
      fallback: { "#SRC-0": weights[0]! },
    });
    const result = await allocate([src, destination()], [trackedFiller(src, 175_000), filler("BACK", 145_000)]);
    expect(moveList(result)).toEqual(["#BACK>#DST"]);
    expect(reasons(result)).toEqual({ ["#SRC-5"]: "fallback_weight_no_transfer" });
  });

  it("does not let fallback weights justify a transfer", async () => {
    const src = source();
    const result = await allocate(
      [src, destination()],
      [trackedFiller(src, 175_000, { weightBasis: "fallback" }), filler("BACK", 145_000)],
    );
    expect(moveList(result)).toEqual(["#BACK>#DST"]);
    expect(reasons(result)).toEqual({ ["#SRC-5"]: "fallback_weight_no_transfer" });
  });
});

describe("compo fill allocation: evidence", () => {
  it("fills a proven vacancy with a fallback weight and labels it conditional", async () => {
    const result = await allocate(
      [clan("A", without(175_000))],
      [filler("P1", 175_000, { weightBasis: "fallback" })],
    );
    expect(result.moves[0]).toMatchObject({ weightBasis: "fallback" });
    expect(summary(result, "#A").basis).toBe("conditional");
  });

  it("never reads unknown, contradictory or unproven membership as clanless", async () => {
    const stale = clan("STALE", LADDER, { membership: "stale" });
    const full = clan("FULL", LADDER);
    const result = await allocate(
      [clan("A", without(175_000)), stale, full],
      [
        filler("UNKNOWN", 175_000, { clanState: "unknown" }),
        filler("NOTAG", 175_000, { clanState: "known" }),
        filler("MISSING", 175_000, { clanState: "known", clanTag: "#FULL" }),
        trackedFiller(stale, 175_000),
        // On FULL's proven roster although the account record says clanless.
        filler("FULL-5", 175_000),
        trackedFiller(full, 174_000, { weight: 170_000 }),
      ],
    );
    expect(result.moves).toEqual([]);
    expect(reasons(result)).toEqual({
      "#UNKNOWN": "membership_unknown",
      "#NOTAG": "membership_inconsistent",
      "#MISSING": "membership_inconsistent",
      "#STALE-5": "source_roster_unconfirmed",
      "#FULL-5": "membership_inconsistent",
      "#FULL-6": "weight_evidence_mismatch",
    });
  });

  it("counts each account once and excludes unusable weights", async () => {
    const result = await allocate(
      [clan("A", without(175_000, 165_000))],
      [filler("P1", 175_000), filler("p1", 175_000), filler("NONE", null), filler("HUGE", 999_000)],
    );
    expect(result.moves).toHaveLength(1);
    expect(result.excluded.map((entry) => entry.reason).sort()).toEqual([
      "duplicate_account",
      "missing_weight",
      "unsupported_weight",
    ]);
  });

  it("rejects an account recorded as clanless while also naming a clan", async () => {
    const result = await allocate(
      [clan("A", without(175_000))],
      [filler("TAGGED", 175_000, { clanTag: "#ELSEWHERE" }), filler("NAMED", 175_000, { clanName: "Elsewhere" })],
    );
    expect(result.moves).toEqual([]);
    expect(reasons(result)).toEqual({ "#TAGGED": "membership_inconsistent", "#NAMED": "membership_inconsistent" });
  });

  it("rejects every copy of an account whose records disagree, in any order", async () => {
    const copies = [filler("P1", 175_000), filler("p1", 165_000)];
    for (const fillers of [copies, [...copies].reverse()]) {
      const result = await allocate([clan("A", without(175_000, 165_000))], fillers);
      expect(result.moves).toEqual([]);
      expect(result.unused).toEqual([]);
      expect(result.excluded.map((entry) => entry.reason)).toEqual(["conflicting_records"]);
    }
    const same = await allocate([clan("A", without(175_000))], [filler("P1", 175_000), filler("p1", 175_000)]);
    expect(same.moves).toHaveLength(1);
    expect(same.excluded.map((entry) => entry.reason)).toEqual(["duplicate_account"]);
  });

  it("never transfers into a clan that is only comparable on fallback weights", async () => {
    const src = clan("SRC", [...without(145_000), 175_000]);
    const weights = without(175_000);
    const dst = clan("DST", weights.map((weight, index) => (index === 0 ? null : weight)), {
      fallback: { "#DST-0": weights[0]! },
    });
    const result = await allocate([src, dst], [trackedFiller(src, 175_000), filler("BACK", 145_000)]);
    expect(moveList(result)).toEqual(["#BACK>#DST"]);
    expect(result.moves.every((move) => move.sourceClanTag === null)).toBe(true);
  });

  it("reports CWL returners beside the confirmed vacancies without counting them", async () => {
    const result = await allocate(
      [clan("A", without(175_000, 165_000), { returnerPlayerTags: ["#AWAY", "#P1"], unverifiedAbsentees: 2 })],
      [filler("P1", 175_000)],
    );
    expect(summary(result, "#A")).toMatchObject({
      vacancyCount: 2,
      plannedMemberCount: 49,
      remainingSlots: 1,
      // P1 is planned as a filler, so it is not also expected back.
      returnerPlayerTags: ["#AWAY"],
      unverifiedAbsentees: 2,
    });
  });

  it("plans nothing without an operational reference", async () => {
    const result = await allocateCompoFill({
      population: null,
      clans: [clan("A", without(175_000))],
      fillers: [filler("P1", 175_000)],
    });
    expect(result.moves).toEqual([]);
    expect(result.unused).toHaveLength(1);
    expect(summary(result, "#A")).toMatchObject({ remainingSlots: 1, notComparableReason: "reference_unavailable" });
  });
});

describe("compo fill allocation: weight schemes", () => {
  it("handles TH19 weights and a future scheme without consumer exclusions", async () => {
    const future = createCompoWeightScheme({
      schemeId: "synthetic",
      version: "synthetic-v2",
      bucketDefinitionVersion: "synthetic-v2",
      bands: [
        { bucket: "TH20", minInclusive: 191_000, maxInclusive: 200_000 },
        ...COMPO_WEIGHT_SCHEME_V1.bands.map((band) => ({
          bucket: band.bucket,
          minInclusive: band.minInclusive,
          maxInclusive: band.maxInclusive,
        })),
      ],
    });
    const weights = LADDER.map((weight) => weight + 18_000);
    const result = await allocateCompoFill({
      population: population(weights, future),
      scheme: future,
      clans: [clan("A", weights.filter((weight) => weight !== 195_000 && weight !== 185_000))],
      fillers: [filler("TH20", 195_000), filler("TH19", 185_000)],
    });
    expect(summary(result, "#A")).toMatchObject({ remainingSlots: 0, afterScore: 1 });
  });
});

describe("compo fill allocation: recomputed validation", () => {
  /** Outside fillers plus transferable accounts of every clan, so transfers and retargets all have options. */
  function generated(seed: number) {
    const random = seededRandom(seed);
    const reference = referencePopulation(syntheticRosters(5 + (seed % 4), seed));
    const clans = Array.from({ length: 2 + (seed % 5) }, (_, index) =>
      clan(`C${index}`, syntheticRoster(random).slice(0, 45 + Math.floor(random() * 6))),
    );
    const outside = Array.from({ length: 4 + (seed % 11) }, (_, index) =>
      filler(`F${index}`, syntheticRoster(random)[Math.floor(random() * 50)]!),
    );
    const tracked = clans.flatMap((source) =>
      [0, 10, 20, 30, 40].map((index) => {
        const member = source.completion.members[index]!;
        return trackedFiller(source, member.weight!, { playerTag: member.playerTag });
      }),
    );
    return { reference, clans, outside, tracked };
  }

  // Seeds 89 and 224 broke the floor and the minimum gain when retargeting was only checked against projections.
  it.each([1, 7, 89, 224])("keeps every transfer clearly beneficial and above the floor (seed %i)", async (seed) => {
    const { reference, clans, outside, tracked } = generated(seed);
    // The same request without transferable accounts is the plan every transfer has to improve on.
    const base = await allocateCompoFill({ population: reference, clans, fillers: outside });
    const result = await allocateCompoFill({ population: reference, clans, fillers: [...outside, ...tracked] });
    const size = reference.rosters.length;
    let gain = 0;
    for (const entry of result.clans) {
      const before = summary(base, entry.clanTag);
      expect(entry.plannedMemberCount).toBe(before.plannedMemberCount);
      if (before.afterScore === null) continue;
      expect(entry.afterScore!).toBeGreaterThanOrEqual(before.afterScore * 0.9 - 1e-9);
      gain += ((entry.afterScore! - before.afterScore) * size) / (before.afterScore * size + 1);
    }
    if (result.moves.some((move) => move.coordination)) expect(gain).toBeGreaterThanOrEqual(0.01);
    else expect(moveList(result)).toEqual(moveList(base));
  }, 60_000);
});

describe("compo fill allocation: conservation over generated alliances", () => {
  it("keeps every account and roster count consistent across the whole plan", async () => {
    const reference = referencePopulation(syntheticRosters(40, 7));
    let pairs = 0;
    for (let seed = 1; seed <= 6; seed += 1) {
      const random = seededRandom(seed);
      const clans = Array.from({ length: 6 }, (_, index) =>
        clan(`C${index}`, syntheticRoster(random).slice(0, 44 + Math.floor(random() * 7))),
      );
      const fillers = Array.from({ length: 30 }, (_, index) => {
        const source = clans[Math.floor(random() * clans.length)]!;
        const member = source.completion.members[index]!;
        return index % 3 === 0
          ? trackedFiller(source, member.weight!, { playerTag: member.playerTag })
          : filler(`F${index}`, syntheticRoster(random)[Math.floor(random() * 50)]!);
      });
      // Few outside fillers on even seeds, so vacancies stay open.
      const designated = seed % 2 === 0 ? fillers.filter((_, index) => index % 3 === 0 || index < 10) : fillers;
      const unique = [...new Map(designated.map((entry) => [entry.playerTag, entry])).values()];
      const result = await allocateCompoFill({ population: reference, clans, fillers: unique });

      const moved = result.moves.map((move) => move.playerTag);
      expect(new Set(moved).size).toBe(moved.length);
      const accounted = [...moved, ...[...result.unused, ...result.unavailable, ...result.excluded].map((e) => e.playerTag)];
      expect(accounted.sort()).toEqual(unique.map((entry) => entry.playerTag).sort());

      // Replay the moves in order: nobody appears twice, nobody is moved from where they are not.
      const rosters = new Map(clans.map((c) => [c.clanTag, new Set(c.completion.members.map((m) => m.playerTag))]));
      for (const move of result.moves) {
        if (move.sourceClanTag) expect(rosters.get(move.sourceClanTag)!.delete(move.playerTag)).toBe(true);
        const roster = rosters.get(move.destinationClanTag)!;
        expect(roster.has(move.playerTag)).toBe(false);
        roster.add(move.playerTag);
        expect(roster.size).toBeLessThanOrEqual(50);
        if (move.coordination) {
          const partner = result.moves.find((entry) => entry.sequence === move.coordination!.partnerSequence)!;
          expect(partner.coordination!.partnerSequence).toBe(move.sequence);
          expect(partner.sequence - move.sequence).toBe(move.coordination.role === "transfer" ? 1 : -1);
          if (move.coordination.role === "transfer") {
            expect(partner.destinationClanTag).toBe(move.sourceClanTag);
            pairs += 1;
          }
        } else {
          expect(move.sourceClanTag).toBeNull();
        }
      }
      for (const entry of result.clans) {
        expect(rosters.get(entry.clanTag)!.size).toBe(entry.plannedMemberCount);
        // No clan ends with fewer accounts than it started with.
        expect(entry.plannedMemberCount).toBeGreaterThanOrEqual(entry.memberCount);
        expect(entry.remainingSlots).toBe(50 - entry.plannedMemberCount);
      }
      // Priority one: every outside filler is used while a comparable vacancy remains.
      const left = result.clans.reduce((sum, entry) => sum + entry.remainingSlots!, 0);
      if (left > 0) expect(result.unused).toEqual([]);
    }
    expect(pairs).toBeGreaterThan(0);
  }, 60_000);
});
