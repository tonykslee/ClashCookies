/**
 * Purpose: the three synthetic screenshot scenarios of `/compo advice` and their edge cases, from persisted context
 * through the real service, planner and command rendering. All names and weights are invented.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCompoAdviceResponsePayload } from "../src/commands/Compo";
import { summarizeCompoWeights } from "../src/helper/compoAdviceRender";
import { CompoAdviceService, countRushedCompoMembers } from "../src/services/CompoAdviceService";
import type { CompoOperationalReference } from "../src/services/CompoOperationalReferenceService";
import { classifyCompoWeight, createCompoWeightScheme, ACTIVE_COMPO_WEIGHT_SCHEME } from "../src/helper/compoWeightScheme";
import { referencePopulation, seededRandom, syntheticRoster, syntheticRosters } from "./helpers/compoCompletionFixture";

const mocks = vi.hoisted(() => ({
  loadActual: vi.fn(),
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
): Promise<{ names: string[]; text: string }> {
  const service = new CompoAdviceService({ load: async () => reference });
  const advice = await service.readAdvice({ guildId: "guild-1", targetTag: "#PYLQ", mode });
  const payload = await buildCompoAdviceResponsePayload({ advice, client: {} as never, includePlayerNames });
  const embed = payload.embeds![0] as any;
  const fields: Array<{ name: string; value: string }> = embed.data.fields ?? [];
  for (const field of fields) expect(field.value.length).toBeLessThanOrEqual(1024);
  return {
    names: fields.map((field) => field.name),
    text: [embed.data.title, embed.data.description ?? "", ...fields.map((field) => `${field.name}\n${field.value}`)].join("\n\n"),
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

  it("lists weight priorities and a hypothetical completion, with no band controls or probabilities", async () => {
    const { names, text } = await render(eligible);
    expect(names).toEqual([
      "Roster facts",
      "Current score",
      "Recruitment priorities (6 to add)",
      "Projected completion (hypothetical)",
      "Reference",
    ]);
    expect(text).toContain("Members: 44 / 50 (6 vacancies)");
    expect(text).toContain("The roster has 6 vacancies, so it has no score of its own yet.");
    expect(text).toMatch(/1\. \*\*TH\S+ weight\*\*/);
    expect(text).toContain("Age 2 day(s), limit 14");
    expect(text).toMatch(/Coverage: 120 real rosters from other clans, totals \S+-\S+/);
    expect(text).toMatch(/Would total \d\.\d+m and be similar to/);
    expect(text).toContain("Not a matchmaking probability");
    expect(text).not.toMatch(/\d%|match ?rate|Replacement/i);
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

    expect(text).toContain("If CWL returners come back (hypothetical)");
    expect(text).toContain("Returning: Away Demo");
    expect(text).not.toContain("Gone Demo");
    expect(text).toContain("they may not return");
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

    expect(text).not.toContain("CWL returners");
    expect(text).not.toContain("Away Demo");
  });

  it("counts returners without naming them where others can read", async () => {
    mocks.prisma.clanHomeMembershipPeriod.findMany.mockResolvedValue([{ clanTag: "#PYLQ", playerTag: "#AWAY" }]);
    mocks.prisma.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#CWL" }]);
    mocks.prisma.playerCurrent.findMany.mockResolvedValue([seen("#AWAY", "Away Demo", "#CWL", 165_000)]);

    const { text } = await render(eligible, "actual", false);

    expect(text).toContain("Returning: 1 member(s)");
    expect(text).not.toMatch(/Away Demo|#AWAY/);
  });

  it("still advises when the returner lookup fails", async () => {
    mocks.prisma.clanHomeMembershipPeriod.findMany.mockRejectedValue(new Error("offline"));
    const { names } = await render(eligible);
    expect(names).toContain("Projected completion (hypothetical)");
  });
});

describe("full roster replacement advice", () => {
  it("scores the roster factually and offers single swaps, not recruits", async () => {
    const weights = typical.map((weight, index) => (index >= 20 && index < 26 ? 90_000 : weight));
    mocks.loadActual.mockResolvedValue(actualContext(weights.map((weight, i) => member(i, weight))));

    const { names, text } = await render(eligible);

    expect(names).toEqual(["Roster facts", "Current score (factual)", "Replacement options", "Reference"]);
    expect(text).toMatch(/• Replace \*\*Demo \d+\*\* \(\S+\) with a TH\S+-weight account/);
    expect(text).toMatch(/similar \d+ → \d+, score \d\.\d{3} → \d\.\d{3}/);
    expect(mocks.prisma.clanHomeMembershipPeriod.findMany).not.toHaveBeenCalled();
  });

  it("names no replacement candidate where others can read", async () => {
    const weights = typical.map((weight, index) => (index >= 20 && index < 26 ? 90_000 : weight));
    mocks.loadActual.mockResolvedValue(actualContext(weights.map((weight, i) => member(i, weight))));

    const { text } = await render(eligible, "actual", false);

    expect(text).toMatch(/• Replace one member \(\S+\) with a TH\S+-weight account \(~\S+\): total \S+, similar/);
    expect(text).not.toMatch(/Demo \d+/);
  });

  it("classifies a TH19 weight as its own band", async () => {
    const weights = typical.map((weight, index) => (index === 0 ? 185_000 : weight));
    mocks.loadActual.mockResolvedValue(actualContext(weights.map((weight, i) => member(i, weight))));
    const { text } = await render(eligible);
    expect(text).toContain("TH19 1 ·");
    expect(text).toContain("Current score (factual)");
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
    expect(names).toEqual(["Roster facts", "Advice unavailable"]);
    expect(text).toContain(message);
    expect(text).toContain("Members: 44 / 50");
    expect(mocks.prisma.clanHomeMembershipPeriod.findMany).not.toHaveBeenCalled();
  });

  it("labels advice built on fallback weights as conditional and scores nothing factually", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(typical.map((weight, i) => member(i, weight, i === 3 ? "current" : "member"))),
    );
    const { names, text } = await render(eligible);
    expect(names).toEqual([
      "Roster facts",
      "Current score",
      "Conditional weights",
      "Replacement options · conditional",
      "Reference",
    ]);
    expect(text).toContain("Not scored. 1 weight(s) are not confirmed.");
    expect(text).toContain("assumed for: Demo 4");
    expect((await render(eligible, "actual", false)).text).not.toMatch(/Demo \d+/);
    expect(text).toContain("With those weights assumed");
  });

  it("withholds advice when a weight is unknown everywhere", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(typical.map((weight, i) => member(i, i === 3 ? null : weight))),
    );
    const { names, text } = await render(eligible);
    expect(names).toEqual(["Roster facts", "Current score", "Advice withheld", "Reference"]);
    expect(text).toContain("No usable weight: Demo 4");
  });

  it("tells an unresolved weight from one outside every supported range and from a fallback", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(
        typical.map((weight, i) => member(i, i === 3 ? null : i === 4 ? 200_000 : weight, i === 5 ? "current" : "member")),
      ),
    );
    const { text } = await render(eligible);
    expect(text).toContain("unresolved 1 · outside supported ranges 1 · fallback 1");
  });

  it("does not plan around an unproven member list", async () => {
    mocks.loadActual.mockResolvedValue(
      actualContext(typical.slice(0, 44).map((weight, i) => member(i, weight)), "stale"),
    );
    const { names, text } = await render(eligible);
    expect(names).toEqual(["Roster facts", "Advice withheld", "Reference"]);
    expect(text).toContain("member list stale");
    expect(text).not.toContain("vacancies");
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
    expect(names).toEqual(["Roster facts", "War roster score (factual)", "Reference"]);
    expect(text).toMatch(/Similar to \d+ of 120 reference rosters/);
    expect(mocks.loadActual).not.toHaveBeenCalled();
  });

  it.each([
    ["member count", { rosterSize: 49 }],
    ["unresolved flag", { hasUnresolvedWeights: true }],
    ["total weight", { totalEffectiveWeight: 1 }],
  ])("scores nothing when the summary disagrees with its members: %s", async (_label, parent) => {
    war(50, "RAW", parent);
    const { names, text } = await render(eligible, "war");
    expect(names).toEqual(["Roster facts", "War roster score", "Reference"]);
    expect(text).toContain("War positions with data: 50 / 50");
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
    expect(names).toEqual(["Roster facts", "War roster score", "Reference"]);
    expect(text).toContain("War positions with data: 50 / 50");
  });

  it("reads the summary and members in one repeatable-read snapshot", async () => {
    war(50);
    await render(eligible, "war");
    expect(mocks.prisma.$transaction).toHaveBeenCalledWith(expect.any(Array), { isolationLevel: "RepeatableRead" });
  });

  it("never calls missing war positions clan vacancies", async () => {
    war(47);
    const { text } = await render(eligible, "war");
    expect(text).toContain("War positions with data: 47 / 50");
    expect(text).toContain("Missing positions are not treated as clan vacancies.");
    expect(text).not.toMatch(/\d+ vacancies|to add|Replace/);
  });

  it("marks estimated weights conditional and unresolved ones unscored", async () => {
    war(50, "FILLED_FROM_LOWER_BLOCK");
    expect((await render(eligible, "war")).names).toContain("War roster score (conditional)");
    war(50, "UNRESOLVED_TRAILING_ZERO");
    expect((await render(eligible, "war")).text).toContain("Not scored. 1 weight(s) are not confirmed.");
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
