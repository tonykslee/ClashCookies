/**
 * Purpose: synthetic, reproducible placement scenarios (#2163) through the real placement service, planner, scorer and
 * reference gate. All names and weights are invented.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  compoPlacementConfidence,
  createCompoPlacementEvaluator,
  summarizeCompoPlacementOutcome,
  toApplicantCompoPlacement,
  type CompoPlacementClan,
} from "../src/helper/compoPlacement";
import { buildCompoPlaceFields, buildCompoPlaceVerdict } from "../src/helper/compoPlaceRender";
import { createCompoWeightScheme, COMPO_WEIGHT_SCHEME_V1 } from "../src/helper/compoWeightScheme";
import { CompoOperationalReferenceService } from "../src/services/CompoOperationalReferenceService";
import { CompoPlacementService } from "../src/services/CompoPlacementService";
import { referencePopulation, seededRandom, syntheticRoster, syntheticRosters } from "./helpers/compoCompletionFixture";
import { fixtureClan, fixtureContext, fixtureTag, ladderReference, LADDER } from "./helpers/compoPlacementFixture";

const prismaMock = vi.hoisted(() => ({
  clanHomeMembershipPeriod: { findMany: vi.fn() },
  cwlTrackedClan: { findMany: vi.fn() },
  playerCurrent: { findMany: vi.fn() },
  fwaPlayerCatalog: { findMany: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

const swapSimulations = vi.hoisted(() => ({ rosters: 0 }));

// Counts how often a roster is prepared for swap simulation, without changing any score.
vi.mock("../src/helper/compoRosterScoring", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/helper/compoRosterScoring")>();
  return {
    ...actual,
    createCompoRosterScorer: (...args: Parameters<typeof actual.createCompoRosterScorer>) => {
      const scorer = actual.createCompoRosterScorer(...args);
      return {
        ...scorer,
        forRoster: (members: Parameters<typeof scorer.forRoster>[0]) => {
          swapSimulations.rosters += 1;
          return scorer.forRoster(members);
        },
      };
    },
  };
});

const load = vi.fn();
const service = new CompoPlacementService({ load });

/** Ladder missing one mid-core account, so exactly one weight completes it. */
const oneShort = (clanTag: string, name: string) => fixtureClan(clanTag, name, LADDER.filter((_, rank) => rank !== 25));
const full = (clanTag: string, name: string) => fixtureClan(clanTag, name, [...LADDER]);
const weakFull = (clanTag: string, name: string) =>
  fixtureClan(clanTag, name, LADDER.map((weight, rank) => (rank === 25 ? 100_000 : weight)));

function evaluate(clans: ReturnType<typeof fixtureClan>[], weight = 155_000, extra: Record<string, unknown> = {}) {
  return service.evaluate({ guildId: "guild-1", weight, context: fixtureContext(clans), ...extra });
}

function byTag(result: Awaited<ReturnType<CompoPlacementService["evaluate"]>>, clanTag: string): any {
  return result.clans.find((clan) => clan.clanTag === clanTag);
}

beforeEach(() => {
  vi.resetAllMocks();
  load.mockResolvedValue(ladderReference());
  prismaMock.clanHomeMembershipPeriod.findMany.mockResolvedValue([]);
  prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#CWL" }]);
  prismaMock.playerCurrent.findMany.mockResolvedValue([]);
  prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
});

describe("placement across several clans", () => {
  it("lists a suitable vacancy before a suitable replacement and loads the reference once", async () => {
    const result = await evaluate([weakFull("#PYL", "Weak Full"), full("#GRJ", "Settled"), oneShort("#QUV", "One Short")]);

    expect(result.outcome).toBe("eligible");
    expect(result.clans.map((clan) => [clan.clanName, clan.availability, clan.verdict])).toEqual([
      ["One Short", "vacancy", "fits"],
      ["Weak Full", "replacement", "fits"],
      ["Settled", "replacement", "does_not_fit"],
    ]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.reference).toEqual({ status: "ELIGIBLE", ageDays: 2, rosterCount: 10 });
  });

  it("judges the exact incoming weight, not only its band", async () => {
    const clans = [oneShort("#QUV", "One Short")];
    // Both are TH16 weights; only 155k restores the roster exactly.
    const exact = byTag(await evaluate(clans, 155_000), "#QUV");
    const edge = byTag(await evaluate(clans, 160_000), "#QUV");

    expect(exact.vacancy.afterScore).toBe(1);
    expect(edge.vacancy.afterScore).toBeLessThan(exact.vacancy.afterScore);
    expect(edge.vacancy.beforeScore).toBe(exact.vacancy.beforeScore);
  });

  it("says no clan is suitable only when every clan could be evaluated", async () => {
    const settled = await evaluate([full("#GRJ", "Settled")], 60_000);
    expect(settled.outcome).toBe("no_suitable_clan");

    const stale = fixtureClan("#QUV", "Stale", [...LADDER], { coverage: "stale" });
    const mixed = await evaluate([full("#GRJ", "Settled"), stale], 60_000);
    expect(mixed.outcome).toBe("insufficient_evidence");
    expect(byTag(mixed, "#QUV")).toMatchObject({
      verdict: "unknown",
      reason: "membership_unconfirmed",
      vacancyCount: null,
      availability: null,
      memberCount: 50,
    });
  });

  it("follows the shared scorer: a weak account below the scored core still fits an open slot", async () => {
    const result = await evaluate([oneShort("#QUV", "One Short")], 40_000);
    const clan = byTag(result, "#QUV");

    expect(clan).toMatchObject({ verdict: "fits", availability: "vacancy", vacancyCount: 1 });
    // The exact weight still lowers the result; it just stays inside the shared acceptance ratio.
    expect(clan.vacancy.afterScore).toBeLessThan(clan.vacancy.beforeScore);
    expect(clan.vacancy.retainedShare).toBeGreaterThanOrEqual(0.9);
  });

  it("only considers the caller's candidate clans, and none means none", async () => {
    const clans = [oneShort("#QUV", "One Short"), weakFull("#PYL", "Weak Full")];
    const filtered = await evaluate(clans, 155_000, { clanTags: ["pyl"] });
    expect(filtered.clans.map((clan) => clan.clanTag)).toEqual(["#PYL"]);

    const none = await evaluate(clans, 155_000, { clanTags: [] });
    expect(none).toMatchObject({ clans: [], outcome: "no_suitable_clan" });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("is missing evidence, not unsuitable, with no tracked clans", async () => {
    expect(await evaluate([])).toMatchObject({ outcome: "insufficient_evidence", reference: null });
  });
});

describe("weights", () => {
  it("marks a plan that relies on a fallback weight as conditional", async () => {
    const clan = fixtureClan("#QUV", "Fallback", [
      ...LADDER.filter((_, rank) => rank !== 25).slice(0, 48),
      { weight: 131_000, source: "current" },
    ]);
    const result = byTag(await evaluate([clan]), "#QUV");
    expect(result).toMatchObject({ basis: "conditional", verdict: "fits" });
  });

  it("cannot judge a clan with a member whose weight is unknown, but keeps its open slot", async () => {
    const clan = fixtureClan("#QUV", "Missing", [...LADDER.slice(0, 48), null]);
    const result = await evaluate([clan]);
    expect(byTag(result, "#QUV")).toMatchObject({ verdict: "unknown", reason: "unknown_weight", vacancyCount: 1 });
    expect(result.outcome).toBe("insufficient_evidence");
  });

  it("supports TH19 and reports a weight outside every band as unsupported without loading a reference", async () => {
    const th19 = await evaluate([oneShort("#QUV", "One Short")], 186_000);
    expect(th19.incomingBucket).toBe("TH19");
    expect(byTag(th19, "#QUV").verdict).not.toBe("unknown");

    load.mockClear();
    const unsupported = await evaluate([oneShort("#QUV", "One Short")], 250_000);
    expect(unsupported).toMatchObject({ incomingBucket: null, outcome: "insufficient_evidence", reference: null });
    expect(byTag(unsupported, "#QUV")).toMatchObject({ reason: "unsupported_incoming_weight", vacancyCount: 1 });
    expect(load).not.toHaveBeenCalled();
  });

  it("follows a future scheme without any code change", async () => {
    const scheme = createCompoWeightScheme({
      ...COMPO_WEIGHT_SCHEME_V1,
      version: "test-th20",
      bands: [{ bucket: "TH20", minInclusive: 191_000, maxInclusive: 200_000 }, ...COMPO_WEIGHT_SCHEME_V1.bands],
    });
    load.mockResolvedValue(ladderReference({ scheme }));

    const result = await new CompoPlacementService({ load }, scheme).evaluate({
      weight: 195_000,
      context: fixtureContext([oneShort("#QUV", "One Short")]),
    });

    expect(result.incomingBucket).toBe("TH20");
    expect(byTag(result, "#QUV").verdict).not.toBe("unknown");
  });
});

describe("reference gate", () => {
  // Plain functions: the suite resets every vi.fn before each test.
  const settings = (value: string | null) => ({ get: async () => value, set: async () => undefined });
  const population = ladderReference();
  if (population.status !== "ELIGIBLE") throw new Error("fixture");
  const populations = { loadCurrent: async () => ({ status: "AVAILABLE", population: population.population }) };

  it.each([
    ["not enabled", null, "2026-12-11T00:00:00.000Z", "not_activated"],
    ["expired", "enabled", "2027-01-11T00:00:00.000Z", "reference_expired"],
  ])("withholds recommendations while the reference is %s, keeping facts", async (_label, value, now, reason) => {
    const gate = new CompoOperationalReferenceService({
      settings: settings(value),
      populations: populations as never,
      now: () => new Date(now),
    });
    const result = await new CompoPlacementService(gate).evaluate({
      weight: 155_000,
      context: fixtureContext([oneShort("#QUV", "One Short")]),
    });

    expect(result).toMatchObject({ outcome: "insufficient_evidence", reference: { status: "UNAVAILABLE", reason } });
    expect(byTag(result, "#QUV")).toMatchObject({ verdict: "unknown", vacancyCount: 1, memberCount: 49 });
  });

  it("uses whichever generation is current on each request, so a rollback takes effect at once", async () => {
    const weak = [oneShort("#QUV", "One Short")];
    const first = byTag(await evaluate(weak), "#QUV");
    load.mockResolvedValue(ladderReference({ weights: LADDER.map((weight) => weight - 20_000) }));
    const changed = byTag(await evaluate(weak), "#QUV");
    load.mockResolvedValue(ladderReference());
    const rolledBack = byTag(await evaluate(weak), "#QUV");

    expect(changed.vacancy.afterScore).not.toBe(first.vacancy.afterScore);
    expect(rolledBack).toEqual(first);
  });
});

describe("CWL recovery", () => {
  /** Thirty-five members with fifteen home members seen in a CWL clan. */
  function recovering(away: number) {
    const clan = fixtureClan("#QUV", "Recovering", LADDER.slice(0, 35));
    const tags = Array.from({ length: away }, (_, index) => fixtureTag(500 + index));
    prismaMock.clanHomeMembershipPeriod.findMany.mockResolvedValue(tags.map((playerTag) => ({ clanTag: "#QUV", playerTag })));
    prismaMock.playerCurrent.findMany.mockResolvedValue(
      tags.map((playerTag) => ({
        playerTag,
        playerName: "Away",
        currentClanTag: "#CWL",
        currentWeight: null,
        lastSource: "activity_observe",
        lastFetchedAt: new Date(),
      })),
    );
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue(
      tags.map((playerTag, index) => ({ playerTag, latestKnownWeight: LADDER[35 + index] })),
    );
    return clan;
  }

  it("keeps returners separate from confirmed vacancies and prefers a vacancy that outlasts them", async () => {
    const result = await evaluate([recovering(15), oneShort("#PYL", "One Short")]);
    const clan = byTag(result, "#QUV");

    expect(clan).toMatchObject({ vacancyCount: 15, availability: "vacancy", verdict: "fits" });
    expect(clan.returners).toMatchObject({ count: 15, openSlotsAfterReturn: 0, fit: null });
    expect(result.clans.map((entry) => entry.clanTag)).toEqual(["#PYL", "#QUV"]);
    expect(toApplicantCompoPlacement(result).options.map((option) => [option.clanTag, option.fit])).toEqual([
      ["#PYL", "supported"],
      ["#QUV", "conditional"],
    ]);
  });

  it("evaluates the slots that stay open once returners are back", async () => {
    const clan = byTag(await evaluate([recovering(10)]), "#QUV");
    expect(clan.returners).toMatchObject({ count: 10, openSlotsAfterReturn: 5 });
    expect(clan.returners.fit).toMatchObject({ basis: "evidence" });
  });

  it("still evaluates the confirmed roster when the returner lookup fails", async () => {
    prismaMock.clanHomeMembershipPeriod.findMany.mockRejectedValue(new Error("offline"));
    const clan = byTag(await evaluate([oneShort("#QUV", "One Short")]), "#QUV");
    expect(clan).toMatchObject({ verdict: "fits", returners: null });
  });

  it("reads returners for all incomplete clans with one query per table", async () => {
    const other = oneShort("#PYL", "One Short");
    await evaluate([recovering(5), other, full("#GRJ", "Settled")]);
    expect(prismaMock.clanHomeMembershipPeriod.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.playerCurrent.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("returner evidence and fit confidence", () => {
  const applicantFit = (result: Awaited<ReturnType<CompoPlacementService["evaluate"]>>) =>
    toApplicantCompoPlacement(result).options.map((option) => option.fit);

  it("never claims a lasting fit when returners could not be looked up", async () => {
    prismaMock.clanHomeMembershipPeriod.findMany.mockRejectedValue(new Error("offline"));
    const failed = await evaluate([oneShort("#QUV", "One Short")]);
    const noGuild = await service.evaluate({ weight: 155_000, context: fixtureContext([oneShort("#QUV", "One Short")]) });

    for (const result of [failed, noGuild]) {
      expect(byTag(result, "#QUV")).toMatchObject({ verdict: "fits", unverifiedAbsentees: null });
      expect(applicantFit(result)).toEqual(["conditional"]);
    }
  });

  it("stays conditional while an absent home member's whereabouts are unknown", async () => {
    prismaMock.clanHomeMembershipPeriod.findMany.mockResolvedValue([{ clanTag: "#QUV", playerTag: fixtureTag(700) }]);
    const result = await evaluate([oneShort("#QUV", "One Short")]);

    expect(byTag(result, "#QUV")).toMatchObject({ unverifiedAbsentees: 1, returners: null });
    expect(applicantFit(result)).toEqual(["conditional"]);
  });

  it("is supported only when the simulated fit after returners holds on evidence weights", () => {
    const fit = { beforeScore: 1, afterScore: 1, retainedShare: 1, fits: true, basis: "evidence" } as const;
    const clan = (returners: unknown) =>
      ({
        verdict: "fits",
        basis: "evidence",
        availability: "vacancy",
        unverifiedAbsentees: 0,
        returners,
      }) as CompoPlacementClan;
    const back = (openSlotsAfterReturn: number, value: unknown) => ({ count: 2, openSlotsAfterReturn, fit: value });

    expect(compoPlacementConfidence(clan(null))).toBe("supported");
    expect(compoPlacementConfidence(clan(back(1, fit)))).toBe("supported");
    for (const returners of [
      back(0, null),
      back(1, null),
      back(1, { ...fit, fits: false }),
      back(1, { ...fit, basis: "conditional" }),
    ]) {
      expect(compoPlacementConfidence(clan(returners))).toBe("conditional");
    }
  });
});

describe("conditional rejections", () => {
  const insufficient = (result: Awaited<ReturnType<CompoPlacementService["evaluate"]>>) => {
    // The confirmed-roster verdict stays; only the alliance-wide claim is withheld.
    expect(byTag(result, "#QUV").verdict).toBe("does_not_fit");
    expect(result.outcome).toBe("insufficient_evidence");
    expect(buildCompoPlaceVerdict(result)).toContain("Not enough evidence");
    expect(toApplicantCompoPlacement(result)).toEqual({ outcome: "insufficient_evidence", options: [] });
  };

  it("does not rule out a full clan on fallback weights, and says it is conditional", async () => {
    const clan = fixtureClan("#QUV", "Fallback", [...LADDER.slice(0, 49), { weight: 131_000, source: "current" }]);
    const result = await evaluate([clan], 60_000);

    insufficient(result);
    const fields = buildCompoPlaceFields({ result, observations: [], labels: new Map() });
    expect(fields.find((field) => field.name === "Replacements — full clans")?.value).toContain(
      "no single swap improves it · conditional",
    );
  });

  it.each([
    ["the returner lookup fails", () => prismaMock.clanHomeMembershipPeriod.findMany.mockRejectedValue(new Error("x"))],
    [
      "an absent home member is unverified",
      () =>
        prismaMock.clanHomeMembershipPeriod.findMany.mockResolvedValue([
          { clanTag: "#QUV", playerTag: fixtureTag(700) },
        ]),
    ],
  ])("does not rule out an open slot when %s", async (_label, arrange) => {
    arrange();
    // Another top-weight account makes an already top-heavy roster much harder to complete.
    insufficient(await evaluate([fixtureClan("#QUV", "Top Heavy", Array<number>(39).fill(180_000))], 180_000));
  });

  it("still rules out an open slot when returners were fully checked", async () => {
    const result = await evaluate([fixtureClan("#QUV", "Top Heavy", Array<number>(39).fill(180_000))], 180_000);
    expect(result.outcome).toBe("no_suitable_clan");
    expect(toApplicantCompoPlacement(result)).toEqual({ outcome: "no_suitable_clan", options: [] });
  });

  it("rules a clan out only when no uncertainty is left", () => {
    const rejected = (extra: object) =>
      summarizeCompoPlacementOutcome([
        {
          verdict: "does_not_fit",
          basis: "evidence",
          availability: "vacancy",
          unverifiedAbsentees: 0,
          returners: null,
          ...extra,
        } as CompoPlacementClan,
      ]);
    const fit = { fits: false, basis: "evidence" };
    const back = (openSlotsAfterReturn: number, value: unknown) => ({
      returners: { count: 2, openSlotsAfterReturn, fit: value },
    });

    expect(rejected({})).toBe("no_suitable_clan");
    expect(rejected(back(1, fit))).toBe("no_suitable_clan");
    expect(rejected({ availability: "replacement", unverifiedAbsentees: null })).toBe("no_suitable_clan");
    for (const uncertain of [
      { basis: "conditional" },
      { availability: "replacement", basis: "conditional" },
      { unverifiedAbsentees: null },
      { unverifiedAbsentees: 1 },
      back(0, null),
      back(1, null),
      back(1, { ...fit, fits: true }),
      back(1, { ...fit, basis: "conditional" }),
    ]) {
      expect(rejected(uncertain)).toBe("insufficient_evidence");
    }
  });
});

describe("replacement simulations", () => {
  const evidence = ladderReference();
  if (evidence.status !== "ELIGIBLE") throw new Error("fixture");
  const run = (completion: object, weight = 155_000) =>
    createCompoPlacementEvaluator(evidence.population, weight)({
      clanTag: "#QUV",
      clanName: "Full",
      shortName: null,
      completion: { clanTag: "#QUV", membership: "confirmed", ...completion } as never,
    }) as any;
  const members = (first: { playerTag?: string; weight?: number | null } = {}) =>
    LADDER.map((weight, rank) => ({ playerTag: fixtureTag(rank), weight, ...(rank === 25 ? first : {}) }));

  it.each(["fallbackWeights", "assumedWeights"])("uses the planner's normalized %s", (key) => {
    const bare = fixtureTag(25).slice(1).toLowerCase();
    const clan = run({ members: members({ weight: 0 }), [key]: { [bare]: 100_000 } });

    expect(clan).toMatchObject({ verdict: "fits", basis: "conditional" });
    expect(clan.swaps[0]).toMatchObject({
      removePlayerTag: fixtureTag(25),
      removeWeight: 100_000,
      removeWeightSource: key === "assumedWeights" ? "assumed" : "fallback",
    });
  });

  it("reports unknown, not no fit, when a swap cannot be simulated", () => {
    // A member carrying the simulation's reserved tag makes every other swap impossible.
    const clan = run({ members: members({ playerTag: "#INCOMING" }) }, 60_000);

    expect(clan).toMatchObject({ verdict: "unknown", reason: "simulation_unavailable" });
  });

  it("does not simulate swaps while filling the fiftieth slot", async () => {
    swapSimulations.rosters = 0;
    await evaluate([oneShort("#QUV", "One Short")]);
    expect(swapSimulations.rosters).toBe(0);
  });
});

describe("applicant-safe result", () => {
  it("exposes only the eligible clan, availability and fit", async () => {
    const result = await evaluate([weakFull("#PYL", "Weak Full"), full("#GRJ", "Settled")]);
    expect(toApplicantCompoPlacement(result)).toEqual({
      outcome: "eligible",
      options: [{ clanTag: "#PYL", clanName: "Weak Full", availability: "replacement", fit: "supported" }],
    });
  });

  it("distinguishes no eligible clan from unavailable evidence", async () => {
    expect(toApplicantCompoPlacement(await evaluate([full("#GRJ", "Settled")], 60_000))).toEqual({
      outcome: "no_suitable_clan",
      options: [],
    });
    load.mockResolvedValue({ status: "UNAVAILABLE", reason: "native_head_unavailable", ageDays: null });
    expect(toApplicantCompoPlacement(await evaluate([full("#GRJ", "Settled")]))).toEqual({
      outcome: "insufficient_evidence",
      options: [],
    });
  });
});

/** Reproducible cost of one alliance-wide request; the bound is generous so slow CI machines do not flake. */
describe("alliance-wide cost", () => {
  it("evaluates a 20-clan alliance against 400 reference rosters", async () => {
    const random = seededRandom(3);
    load.mockResolvedValue({ status: "ELIGIBLE", ageDays: 2, population: referencePopulation(syntheticRosters(400, 7)) });
    const clans = Array.from({ length: 20 }, (_, index) =>
      fixtureClan(`#C${index}`, `Clan ${index}`, syntheticRoster(random).slice(0, index < 14 ? 50 : index < 18 ? 45 : 35)),
    );
    const startedAt = performance.now();

    const result = await evaluate(clans, 152_000);
    const elapsed = performance.now() - startedAt;

    console.log(`[compo-placement-benchmark] clans=20 references=400 duration_ms=${Math.round(elapsed)}`);
    expect(result.clans.every((clan) => clan.verdict !== "unknown")).toBe(true);
    expect(elapsed).toBeLessThan(30_000);
  }, 60_000);
});
