/**
 * Purpose: the three synthetic screenshot scenarios of `/compo advice` and their edge cases, from persisted context
 * through the real service, planner and command rendering. All names and weights are invented.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCompoAdviceResponsePayload } from "../src/commands/Compo";
import { summarizeCompoWeights } from "../src/helper/compoAdviceRender";
import { isCompoReferenceBandSupported } from "../src/helper/compoAdviceComparison";
import { CompoAdviceService, countRushedCompoMembers, stabilizeFullRosterActions } from "../src/services/CompoAdviceService";
import type { CompoCompletionResult } from "../src/helper/compoRosterCompletion";
import type { CompoOperationalReference } from "../src/services/CompoOperationalReferenceService";
import { classifyCompoWeight, createCompoWeightScheme, ACTIVE_COMPO_WEIGHT_SCHEME } from "../src/helper/compoWeightScheme";
import { referencePopulation, seededRandom, syntheticRoster, syntheticRosters } from "./helpers/compoCompletionFixture";

const mocks = vi.hoisted(() => ({
  loadActual: vi.fn(),
  refreshActual: vi.fn(),
  prisma: {
    $transaction: vi.fn(),
    trackedClan: { findMany: vi.fn() },
    fwaTrackedClanWarRosterCurrent: { findMany: vi.fn() },
    fwaTrackedClanWarRosterMemberCurrent: { findMany: vi.fn() },
    clanHomeMembershipPeriod: { findMany: vi.fn() },
    cwlTrackedClan: { findMany: vi.fn() },
    playerCurrent: { findMany: vi.fn() },
    fwaPlayerCatalog: { findMany: vi.fn() },
  },
}));

vi.mock("../src/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("../src/services/CompoActualStateService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/CompoActualStateService")>()),
  loadCompoActualStateContext: mocks.loadActual,
  CompoActualStateService: class { refreshState = mocks.refreshActual; },
}));

const eligible: CompoOperationalReference = {
  status: "ELIGIBLE",
  ageDays: 2,
  population: referencePopulation(syntheticRosters(120, 7)),
};
const typical = syntheticRoster(seededRandom(99));

type Source = "member" | "current" | "war" | null;

function member(index: number, weight: number | null, source: Source = "member") {
  return {
    clanTag: "#PYLQ",
    playerTag: `#P${index}`,
    playerName: `Demo ${index + 1}`,
    townHall: 17,
    resolvedWeight: weight,
    resolvedBucket: weight === null ? null : classifyCompoWeight(ACTIVE_COMPO_WEIGHT_SCHEME, weight),
    resolvedWeightSource: weight === null ? null : source,
  };
}

function seen(playerTag: string, playerName: string, currentClanTag: string, currentWeight: number | null) {
  return { playerTag, playerName, currentClanTag, currentWeight, lastSource: "activity_observe", lastFetchedAt: new Date() };
}

function actualContext(members: ReturnType<typeof member>[], coverage = "complete") {
  const bucketCounts: Record<string, number> = {};
  for (const row of members) {
    if (row.resolvedBucket) bucketCounts[row.resolvedBucket] = (bucketCounts[row.resolvedBucket] ?? 0) + 1;
  }
  return {
    trackedClanTags: ["#PYLQ"],
    latestSourceSyncedAt: new Date("2026-12-12T00:00:00.000Z"),
    clans: [{
      clanTag: "#PYLQ",
      clanName: "Demo Clan",
      base: { memberCount: members.length, bucketCounts, rosterCoverage: coverage },
      members,
    }],
  };
}

/** Renders exactly what the command sends, as plain text. */
async function render(
  reference: CompoOperationalReference,
  mode: "actual" | "war" = "actual",
  includePlayerNames = true,
  options: { refresh?: boolean; details?: boolean; targetBandMax?: number } = {},
): Promise<{ names: string[]; text: string; partialWeightRange: { min: number; max: number } | null; partialAdviceStable: boolean }> {
  const service = new CompoAdviceService({ load: async () => reference });
  const advice = await service[options.refresh ? "refreshAdvice" : "readAdvice"]({
    guildId: "guild-1",
    targetTag: "#PYLQ",
    mode,
    targetBandMax: options.targetBandMax ?? null,
  });
  const payload = await buildCompoAdviceResponsePayload({
    advice,
    client: {} as never,
    includePlayerNames,
    details: options.details,
  });
  const embed = payload.embeds![0] as any;
  const fields: Array<{ name: string; value: string }> = embed.data.fields ?? [];
  for (const field of fields) expect(field.value.length).toBeLessThanOrEqual(1024);
  return {
    names: fields.map((field) => field.name),
    text: [embed.data.title, embed.data.description ?? "", ...fields.map((field) => `${field.name}\n${field.value}`), embed.data.footer?.text ?? ""].join("\n\n"),
    partialWeightRange: advice.kind === "ready" ? advice.partialWeightRange : null,
    partialAdviceStable: advice.kind === "ready" && advice.partialAdviceStable,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const table of Object.values(mocks.prisma)) {
    if ("findMany" in table) table.findMany.mockResolvedValue([]);
  }
  mocks.prisma.$transaction.mockImplementation((queries: Promise<unknown>[]) => Promise.all(queries));
});

describe("normal recruitment advice", () => {
  beforeEach(() => {
    mocks.loadActual.mockResolvedValue(actualContext(typical.slice(0, 44).map((weight, i) => member(i, weight))));
  });

  it("leads with projected health, the bucket comparison and what to recruit", async () => {
    const { names, text } = await render(eligible);
    expect(names).toEqual([
      "Composition health",
      expect.stringMatching(/^Composition vs \d\.\d\d–\d\.\d\dM reference$/),
      "Recruit 6",
    ]);
    expect(text).toContain("Members 44/50 (6 open)");
    expect(text).toMatch(/\*\*(Strong|Comfortable|Caution|Concern)\*\* once filled \(projected\) — similar to \*\*\d+\*\* of 120/);
    expect(text).toMatch(/Bucket Now Proj {2}Ref Diff/);
    expect(text).toMatch(/Now \d\.\d\dM → projected \d\.\d\dM/);
    expect(text).toContain("Reference data: Dec 10, 2026 · 2 day(s) old · valid for 14 days");
    expect(text).toMatch(/120 clans · \d\.\d{3}–\d\.\d{3}M/);
    expect(text).not.toMatch(/relative score|match ?rate|Replacement/i);
  });

  it("keeps scores and tested alternatives in the details view", async () => {
    const { names, text } = await render(eligible, "actual", true, { details: true });
    expect(names).toEqual(["Composition health", "Scores", "Tested completions", "Roster evidence", "Reference and health guide"]);
    expect(text).toMatch(/Best completion: relative score \d\.\d{3}/);
    expect(text).toContain("Strong ≥30% · Comfortable ≥17% · Caution ≥8% · Concern below that");
  });

  it("shows home members away in CWL as a separate hypothetical scenario", async () => {
    mocks.prisma.clanHomeMembershipPeriod.findMany.mockResolvedValue([{ clanTag: "#PYLQ", playerTag: "#AWAY" }, { clanTag: "#PYLQ", playerTag: "#P0" }, { clanTag: "#PYLQ", playerTag: "#GONE" }]);
    mocks.prisma.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#CWL" }]);
    mocks.prisma.playerCurrent.findMany.mockResolvedValue([
      seen("#AWAY", "Away Demo", "#CWL", null),
      seen("#GONE", "Gone Demo", "#ELSEWHERE", 150_000),
    ]);
    mocks.prisma.fwaPlayerCatalog.findMany.mockResolvedValue([{ playerTag: "#AWAY", latestKnownWeight: 165_000 }]);

    const { text } = await render(eligible);
    expect(text).toContain("CWL: 1 home member(s) seen in a CWL clan may not return.");
    expect(text).not.toContain("Away Demo");

    const details = (await render(eligible, "actual", true, { details: true })).text;
    expect(details).toContain("If CWL returners come back (hypothetical)");
    expect(details).toContain("Returning: Away Demo");
    expect(details).not.toContain("Gone Demo");
  });

  it.each([
    ["an old observation", { lastFetchedAt: new Date(Date.now() - 7 * 60 * 60 * 1000) }],
    ["no observation time", { lastFetchedAt: null }],
    ["derived player state", { lastSource: "todo_snapshot" }],
  ])("does not present CWL membership from %s as current", async (_label, stale) => {
    mocks.prisma.clanHomeMembershipPeriod.findMany.mockResolvedValue([{ clanTag: "#PYLQ", playerTag: "#AWAY" }]);
    mocks.prisma.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#CWL" }]);
    mocks.prisma.playerCurrent.findMany.mockResolvedValue([{ ...seen("#AWAY", "Away Demo", "#CWL", 165_000), ...stale }]);

    const { text } = await render(eligible);

    expect(text).not.toContain("CWL:");
    expect(text).not.toContain("Away Demo");
  });

  it("counts returners without naming them where others can read", async () => {
    mocks.prisma.clanHomeMembershipPeriod.findMany.mockResolvedValue([{ clanTag: "#PYLQ", playerTag: "#AWAY" }]);
    mocks.prisma.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#CWL" }]);
    mocks.prisma.playerCurrent.findMany.mockResolvedValue([seen("#AWAY", "Away Demo", "#CWL", 165_000)]);

    const { text } = await render(eligible, "actual", false, { details: true });

    expect(text).toContain("Returning: 1 member(s)");
    expect(text).not.toMatch(/Away Demo|#AWAY/);
  });

  it("still advises when the returner lookup fails", async () => {
    mocks.prisma.clanHomeMembershipPeriod.findMany.mockRejectedValue(new Error("offline"));
    const { names } = await render(eligible);
    expect(names).toContain("Recruit 6");
  });
});

describe("full roster replacement advice", () => {
  const weights = typical.map((weight, index) => (index >= 20 && index < 26 ? 90_000 : weight));
  beforeEach(() => {
    mocks.loadActual.mockResolvedValue(actualContext(weights.map((weight, i) => member(i, weight))));
  });

  it("scores the roster factually and recommends cumulative bucket swaps without names", async () => {
    const { names, text } = await render(eligible);
    expect(names).toEqual(["Composition health", expect.stringMatching(/^Composition vs/), "Replacements"]);
    expect(text).toMatch(/Members 50\/50 · total \d\.\d\dM/);
    expect(text).toMatch(/Bucket Now {2}Ref Diff/);
    expect(text).toMatch(/• \*\*1× TH\S+ → TH\S+\*\*: \d+ similar \(\d+\.\d%\), total \d\.\d\dM/);
    expect(text).toContain("others in a bucket can differ");
    expect(text).not.toMatch(/Demo \d+|score \d/);
    expect(mocks.prisma.clanHomeMembershipPeriod.findMany).not.toHaveBeenCalled();
  });

  it("shows one bucket swap, not one line per near-equal account", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(
        syntheticRoster(seededRandom(5)).map((weight, i) =>
          member(i, i < 3 ? 187_000 - i * 1_000 : Math.min(180_000, weight + 3_000)),
        ),
      ),
    );
    const { text } = await render({ ...eligible, population: referencePopulation(syntheticRosters(393, 7)) });
    const lines = text.split("\n").filter((line) => line.startsWith("• "));
    expect(lines.map((line) => line.split(":")[0])).toEqual(["• **1× TH19 → TH12**", "• **2× TH19 → TH12**"]);
    expect(text).toContain("Each line is the complete set of swaps");
  });

  it("plans into a chosen lighter band and says when a band cannot be reached", async () => {
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const bands = eligible.status === "ELIGIBLE" ? eligible.population.bands! : [];
    const lighter = [...bands].reverse().find((band) => band.weightMaxInclusive < total)!;
    const { names, text } = await render(eligible, "actual", true, { targetBandMax: lighter.weightMaxInclusive });
    expect(names.at(-1)).toMatch(/^Target \d\.\d\d–\d\.\d\dM$/);
    expect(text).toMatch(/Weight change needed: -\S+ or more/);
    expect(text).toMatch(/Replace \(all together\): \*\*\d+× TH\S+ → TH/);
    expect(text).toMatch(/Result: \d\.\d\dM, similar to/);
    expect(text).not.toMatch(/Demo \d+/);

    const gone = await render(eligible, "actual", true, { targetBandMax: 100_000 });
    expect(gone.text).toContain("The current reference no longer supports that band.");
  });

  it("names members and exact weights only in a private details view", async () => {
    const details = (await render(eligible, "actual", true, { details: true })).text;
    expect(details).toMatch(/\*\*Demo \d+\*\* \(\S+\) → ~\S+ — \d+ similar, score \d\.\d{3}/);
    expect((await render(eligible, "actual", false, { details: true })).text).not.toMatch(/Demo \d+/);
  });

  it("stops planning a chosen band once a newer reference no longer supports it", async () => {
    const population = eligible.status === "ELIGIBLE" ? eligible.population : null!;
    const chosen = population.bands![0]!.weightMaxInclusive;
    const unsupported = population.bands!.map((band) => ({
      ...band,
      targets: Object.fromEntries(Object.keys(band.targets).map((bucket) => [bucket, null])),
    }));

    const { names, text } = await render(
      { ...eligible, population: { ...population, bands: unsupported } },
      "actual",
      true,
      { targetBandMax: chosen },
    );

    expect(names.at(-1)).toBe("Target band");
    expect(text).toContain("The current reference no longer supports that band.");
    expect(text).not.toMatch(/Result:|No reference row/);
  });

  it("still states differences for a full roster whose chosen band cannot be reached", async () => {
    const bands = eligible.status === "ELIGIBLE" ? eligible.population.bands! : [];
    const far = { ...bands[0]!, weightMinInclusive: 1_000_001, weightMaxInclusive: 1_100_000 };
    const population = { ...(eligible as any).population, bands: [far, ...bands] };

    const { text } = await render({ ...eligible, population } as CompoOperationalReference, "actual", true, {
      targetBandMax: far.weightMaxInclusive,
    });

    expect(text).toContain("No tested plan reaches this band.");
    expect(text).toMatch(/^TH\S+ +\d+ +\d+ +(\+|-)?\d+$/m);
  });

  it("classifies a TH19 weight as its own band", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(typical.map((weight, i) => member(i, i === 0 ? 185_000 : weight))),
    );
    const { text } = await render(eligible);
    expect(text).toMatch(/^TH19 +1 /m);
  });
});

describe("composition differences", () => {
  /** Table rows as cells; the last one is Diff. */
  const diffs = (text: string) =>
    text
      .split("\n")
      .filter((line) => /^(<=)?TH\S+ /.test(line))
      .map((line) => line.trim().split(/ +/).at(-1));

  it("states none for an incomplete roster against a band it cannot reach", async () => {
    mocks.loadActual.mockResolvedValue(actualContext(typical.slice(0, 44).map((weight, i) => member(i, weight))));
    const population = (eligible as Extract<CompoOperationalReference, { status: "ELIGIBLE" }>).population;
    const far = { ...population.bands![0]!, weightMinInclusive: 1_000_001, weightMaxInclusive: 1_100_000 };

    const { text } = await render(
      { ...eligible, population: { ...population, bands: [far, ...population.bands!] } } as CompoOperationalReference,
      "actual",
      true,
      { targetBandMax: far.weightMaxInclusive },
    );

    expect(text).toContain("No tested plan reaches this band.");
    expect(text).toContain("No Diff: this roster is not complete and verified.");
    expect(diffs(text).length).toBeGreaterThan(0);
    expect(diffs(text).every((cell) => cell === "?")).toBe(true);
  });

  it("states none for 50 rows whose member list is not confirmed", async () => {
    mocks.loadActual.mockResolvedValue(actualContext(typical.map((weight, i) => member(i, weight)), "partial"));
    const { names, text } = await render(eligible);
    expect(names[1]).toBe("Composition");
    expect(text).toContain("**UNKNOWN**");
    expect(diffs(text).every((cell) => cell === "?")).toBe(true);
  });

  it("labels differences and details that rest on fallback weights as conditional", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(typical.slice(0, 44).map((weight, i) => member(i, weight, i === 0 ? "war" : "member"))),
    );
    const { names, text } = await render(eligible);
    expect(names[1]).toMatch(/^Composition vs .* reference · conditional$/);
    expect(text).toContain("lower-confidence fallback weight(s)");

    const details = await render(eligible, "actual", true, { details: true });
    expect(details.names).toContain("Tested completions · conditional");
    expect(details.names.slice(0, 2)).toEqual(["Composition health", "Check before acting"]);
    expect(details.text).toContain("lower-confidence fallback weight(s)");
  });
});

describe("unavailable and conditional evidence", () => {
  it.each([
    ["not_activated", null, "has not been enabled by an operator"],
    ["reference_expired", 20, "20 days old (limit 14)"],
    ["reference_lineage_evidence_mismatch", null, "failed verification (`reference_lineage_evidence_mismatch`)"],
  ])("keeps roster facts and withholds advice: %s", async (reason, ageDays, message) => {
    mocks.loadActual.mockResolvedValue(actualContext(typical.slice(0, 44).map((weight, i) => member(i, weight))));
    const { names, text } = await render({ status: "UNAVAILABLE", reason, ageDays });
    expect(names).toEqual(["Composition health", "Composition", "Advice unavailable"]);
    expect(text).toContain(message);
    expect(text).toContain("Members 44/50");
    expect(text).toContain("**UNKNOWN**");
    expect(text).not.toContain("Reference data:");
    expect(mocks.prisma.clanHomeMembershipPeriod.findMany).not.toHaveBeenCalled();
  });

  it("labels advice built on fallback weights as conditional and scores nothing factually", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(typical.map((weight, i) => member(i, weight, i === 3 ? "current" : "member"))),
    );
    const { names, text } = await render(eligible);
    expect(names).toContain("Replacements · conditional");
    expect(names).toContain("Check before acting");
    expect(text).toMatch(/\*\*\S+\*\* \(conditional\) — similar to/);
    expect(text).toContain("1 lower-confidence fallback weight(s)");
    expect(text).not.toMatch(/Demo \d+/);
    const details = (await render(eligible, "actual", true, { details: true })).text;
    expect(details).toContain("Fallback weight assumed for: **Demo 4**".replace(/\*\*/g, ""));
    expect(details).toContain("With assumed weights");
  });

  it("separates the blocking weight from two usable fallbacks after ACTUAL refresh", async () => {
    const rosters = syntheticRosters(391, 7);
    const reference: CompoOperationalReference = {
      status: "ELIGIBLE",
      ageDays: 12,
      population: referencePopulation([
        ...rosters,
        { clanTag: "#LOW", weights: [...Array(49).fill(118_000), 100_000] },
        { clanTag: "#HIGH", weights: [...Array(49).fill(177_000), 169_000] },
      ]),
    };
    const weights = [7, 7, 4, 9, 7, 9, 6].flatMap((count, index) =>
      Array<number>(count).fill(Math.max(130_000, 186_000 - index * 10_000)),
    );
    weights[0] = 188_000;
    const members = weights.map((weight, i) => member(i, weight, i === 0 ? "war" : i === 1 ? "current" : "member"));
    mocks.loadActual.mockResolvedValue(actualContext([...members, member(49, null)]));
    const { text, partialWeightRange } = await render(reference, "actual", false, { refresh: true });
    expect(mocks.refreshActual).toHaveBeenCalledWith("guild-1", { view: "auto" });
    expect(text).toContain("Members 50/50 · known weight 7.63M");
    expect(text).toContain("393 clans · 5.882–8.842M");
    expect(partialWeightRange).not.toBeNull();
    expect(text).toContain("anonymous");
    expect(text).toContain("must not be read as a player-level weight");
    expect(text).toContain("2 lower-confidence fallback weight(s)");
    expect(text).toMatch(/^\? +1$/m);
    const details = await render(reference, "actual", true, { details: true });
    expect(details.text).toContain("no estimate is assigned to a named player");
    expect(details.text).not.toContain("Demo 50");
    expect(details.text).toContain("Fallback weight assumed for: Demo 1, Demo 2");

    mocks.loadActual.mockResolvedValue(actualContext([...members, member(49, 150_000)]));
    const resolved = await render(reference, "actual", false, { refresh: true });
    expect(resolved.text).toMatch(/Composition vs .* reference · conditional/);
    expect(resolved.text).toMatch(/TH19 +7 +\d+ +[+-]?\d+/);
  });

  it.each([1, 2, 3])("gives conditional best-fit advice with %i unknown weights on an otherwise complete roster", async (unknownCount) => {
    const members = typical.map((weight, i) => member(i, i >= 50 - unknownCount ? null : weight));
    mocks.loadActual.mockResolvedValue(actualContext(members));
    const { names, text } = await render(eligible);
    expect(names).toContain("Check before acting");
    expect(names).not.toContain("Advice withheld");
    expect(names.some((name) => name.startsWith("Action withheld") || name.startsWith("Replacements · conditional"))).toBe(true);
    expect(text).toContain("anonymous");
    expect(text).toContain("must not be read as a player-level weight");
    expect(text).toMatch(/^\? +\d+$/m);
    const details = (await render(eligible, "actual", true, { details: true })).text;
    expect(details).toContain("no estimate is assigned to a named player");
    expect(details).not.toContain("No usable weight:");
  });

  it("matches low and high known compositions to different anonymous missing-weight ranges", async () => {
    const lowReference = Array.from({ length: 5 }, (_, index) => ({
      clanTag: `#LOW${index}`,
      weights: [...Array(48).fill(150_000), 110_000 + index * 1_000, 120_000 + index * 1_000],
    }));
    const highReference = Array.from({ length: 5 }, (_, index) => ({
      clanTag: `#HIGH${index}`,
      weights: [...Array(48).fill(180_000), 150_000 + index * 1_000, 160_000 + index * 1_000],
    }));
    const reference: CompoOperationalReference = {
      status: "ELIGIBLE",
      ageDays: 1,
      population: referencePopulation([...lowReference, ...highReference]),
    };
    mocks.loadActual.mockResolvedValue(actualContext([
      ...Array.from({ length: 48 }, (_, index) => member(index, 150_000)),
      member(48, null), member(49, null),
    ]));
    const lowAdvice = await render(reference, "actual", true, { details: true });
    mocks.loadActual.mockResolvedValue(actualContext([
      ...Array.from({ length: 48 }, (_, index) => member(index, 180_000)),
      member(48, null), member(49, null),
    ]));
    const highAdvice = await render(reference, "actual", true, { details: true });
    expect(lowAdvice.partialWeightRange).not.toBeNull();
    expect(highAdvice.partialWeightRange).not.toBeNull();
    expect(lowAdvice.partialWeightRange!.max).toBeLessThan(highAdvice.partialWeightRange!.min);
    expect(lowAdvice.text).toContain("anonymous");
    expect(highAdvice.text).toContain("anonymous");
    expect(lowAdvice.text).toContain("Plausible whole-roster total");
    expect(highAdvice.text).toContain("Plausible whole-roster total");
    expect(lowAdvice.text).not.toMatch(/Demo 49|Demo 50|TH\d+ assumed/);
    expect(highAdvice.text).not.toMatch(/Demo 49|Demo 50|TH\d+ assumed/);
  });

  it("shows a conditional best-fit reference when the plausible total crosses a band", async () => {
    const rosters = Array.from({ length: 40 }, (_, index) => ({
      clanTag: `#REF${String(index).padStart(2, "0")}`,
      weights: [...Array(49).fill(150_000), index % 2 === 0 ? 149_000 : 151_000],
    }));
    const reference: CompoOperationalReference = {
      status: "ELIGIBLE",
      ageDays: 1,
      population: referencePopulation(rosters),
    };
    mocks.loadActual.mockResolvedValue(actualContext([
      ...Array.from({ length: 49 }, (_, index) => member(index, 150_000)),
      member(49, null),
    ]));
    const { text } = await render(reference);
    expect(text).toMatch(/Composition vs .* reference · conditional/);
    expect(text).toMatch(/Plausible total .* · conditional/);
    expect(text).not.toContain("No reference row: the known weight is a subtotal");
  });

  it("withholds replacement advice when all sensitivity plans replace only unknown-weight players", () => {
    const unknownOnly = {
      status: "PLANNED",
      memberWeights: Array.from({ length: 50 }, (_, index) => ({ playerTag: `#P${index}`, weight: 150_000, source: index === 49 ? "assumed" : "evidence" })),
      replacements: [{ removePlayerTag: "#P49", removeWeight: 150_000, removeWeightSource: "assumed", addBucket: "TH15", addWeight: 150_000, score: 0, similarCountDelta: 1, proportionalGain: 0.1 }],
      replacementSteps: [{ removePlayerTag: "#P49", removeWeight: 150_000, removeWeightSource: "assumed", addBucket: "TH15", addWeight: 150_000, score: 0, similarCountDelta: 1, proportionalGain: 0.1, removeBucket: "TH15", similarCount: 50, similarShare: 1, referenceCount: 50, totalWeight: 7_500_000 }],
    } as unknown as CompoCompletionResult;
    const result = stabilizeFullRosterActions(unknownOnly, unknownOnly, unknownOnly, new Set(["#P49"]));
    expect(result.stable).toBe(false);
    expect(result.completion.status).toBe("PLANNED");
    if (result.completion.status === "PLANNED") {
      expect(result.completion.replacements).toEqual([]);
      expect(result.completion.replacementSteps).toEqual([]);
    }
  });

  it("keeps sparse rosters unscored when more than three weights are unknown", async () => {
    mocks.loadActual.mockResolvedValue(actualContext(typical.map((weight, i) => member(i, i < 4 ? null : weight))));
    const { names, text } = await render(eligible);
    expect(names).toContain("Advice withheld");
    expect(text).toContain("4 missing weights prevent scoring.");
    expect(text).not.toMatch(/Replacements|Recruit \d/);
  });

  it("keeps manual-band planning blocked when a weight is unknown", async () => {
    const bandMax = eligible.population.bands?.find(isCompoReferenceBandSupported)?.weightMaxInclusive;
    expect(bandMax).toBeDefined();
    mocks.loadActual.mockResolvedValue(actualContext(typical.map((weight, i) => member(i, i === 49 ? null : weight))));
    const { text } = await render(eligible, "actual", true, { targetBandMax: bandMax });
    expect(text).not.toContain("anonymous");
    expect(text).not.toContain("no estimate is assigned to a named player");
  });

  it("tells an unresolved weight from one outside every supported range and from a fallback", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(
        typical.map((weight, i) => member(i, i === 3 ? null : i === 4 ? 200_000 : weight, i === 5 ? "current" : "member")),
      ),
    );
    const { text } = await render(eligible, "actual", true, { details: true });
    expect(text).toContain("Unknown 1 · outside supported ranges 1 · fallback 1");
  });

  it("does not plan around an unproven member list", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(typical.slice(0, 44).map((weight, i) => member(i, weight)), "stale"),
    );
    const { names, text } = await render(eligible);
    expect(names).toEqual(["Composition health", "Composition", "Advice withheld"]);
    expect(text).toContain("member list stale");
    expect(text).not.toMatch(/open\)|Recruit \d/);
  });
});

describe("WAR mode", () => {
  function war(count: number, status = "RAW", parent: Record<string, unknown> = {}) {
    const statuses = Array.from({ length: count }, (_, index) => (index === 0 ? status : "RAW"));
    const unresolved = statuses.includes("UNRESOLVED_TRAILING_ZERO");
    mocks.prisma.trackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ", name: "Demo Clan" }]);
    mocks.prisma.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ",
        clanName: "Demo Clan",
        sourceUpdatedAt: new Date("2026-12-12T00:00:00.000Z"),
        rosterSize: count,
        hasUnresolvedWeights: unresolved,
        totalEffectiveWeight:
          count === 50 && !unresolved ? typical.reduce((sum, weight) => sum + weight, 0) : null,
        ...parent,
      },
    ]);
    mocks.prisma.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue(
      typical.slice(0, count).map((weight, index) => ({
        clanTag: "#PYLQ",
        position: index + 1,
        playerTag: `#P${index}`,
        playerName: `Demo ${index + 1}`,
        effectiveWeight: weight,
        effectiveWeightStatus: index === 0 ? status : "RAW",
      })),
    );
  }

  it("scores a complete persisted war roster without recruitment advice", async () => {
    war(50);
    const { names, text } = await render(eligible, "war");
    expect(names).toEqual(["Composition health", expect.stringMatching(/^Composition vs/), "Planning"]);
    expect(text).toContain("War positions 50/50");
    expect(text).toMatch(/similar to \*\*\d+\*\* of 120 reference clans \(\d+\.\d%\)/);
    expect(mocks.loadActual).not.toHaveBeenCalled();
  });

  it.each([
    ["member count", { rosterSize: 49 }],
    ["unresolved flag", { hasUnresolvedWeights: true }],
    ["total weight", { totalEffectiveWeight: 1 }],
  ])("scores nothing when the summary disagrees with its members: %s", async (_label, parent) => {
    war(50, "RAW", parent);
    const { names, text } = await render(eligible, "war");
    expect(names).toEqual(["Composition health", expect.stringMatching(/^Composition/), "Planning"]);
    expect(text).toContain("War positions 50/50");
    expect(text).toContain("its member rows disagree");
  });

  it.each([
    ["a repeated position", 49],
    ["a position above 50", 51],
    ["a position below 1", 0],
  ])("scores nothing for a full roster with %s", async (_label, position) => {
    war(50);
    const rows = await mocks.prisma.fwaTrackedClanWarRosterMemberCurrent.findMany();
    rows[49].position = position;
    const { names, text } = await render(eligible, "war");
    expect(names).toEqual(["Composition health", expect.stringMatching(/^Composition/), "Planning"]);
    expect(text).toContain("**UNKNOWN**");
  });

  it("reads the summary and members in one repeatable-read snapshot", async () => {
    war(50);
    await render(eligible, "war");
    expect(mocks.prisma.$transaction).toHaveBeenCalledWith(expect.any(Array), { isolationLevel: "RepeatableRead" });
  });

  it("never calls missing war positions clan vacancies", async () => {
    war(47);
    const { text } = await render(eligible, "war");
    expect(text).toContain("War positions 47/50");
    expect(text).toContain("Missing war positions are not treated as clan vacancies.");
    expect(text).not.toMatch(/open\)|to add|Recruit \d|Replacements/);
  });

  it("marks estimated weights conditional and unresolved ones unscored", async () => {
    war(50, "FILLED_FROM_LOWER_BLOCK");
    expect((await render(eligible, "war")).text).toContain("(conditional)");
    war(50, "UNRESOLVED_TRAILING_ZERO");
    expect((await render(eligible, "war")).text).toContain("1 weight(s) are not confirmed.");
  });
});

describe("shared weight scheme", () => {
  const future = createCompoWeightScheme({
    schemeId: "future",
    version: "future-v2",
    bucketDefinitionVersion: "future-v2",
    bands: [
      { bucket: "TH20", minInclusive: 191_000, maxInclusive: 200_000 },
      { bucket: "TH19", minInclusive: 181_000, maxInclusive: 190_000, displayGroupId: "<=TH19" },
      { bucket: "TH8_OR_LOWER", minInclusive: 0, maxInclusive: 100_000, displayGroupId: "<=TH19" },
    ],
    optionalDisplayGroupIds: ["TH20"],
  });

  it("derives display groups, keeping unclassified apart from unresolved", () => {
    expect(summarizeCompoWeights(future, [195_000, 185_000, 90_000, 150_000, null])).toEqual({
      weightGroups: [{ label: "TH20", count: 1 }, { label: "<=TH19", count: 2 }],
      unknownWeightCount: 1,
      unclassifiedWeightCount: 1,
    });
  });

  it("derives rushed members from the scheme's buckets", () => {
    const rushed = (resolvedBucket: string, townHall: number) =>
      countRushedCompoMembers([{ resolvedBucket, townHall } as never], future);
    expect(rushed("TH19", 20)).toBe(1);
    expect(rushed("TH20", 20)).toBe(0);
    expect(rushed("TH17", 20)).toBe(0);
  });
});
