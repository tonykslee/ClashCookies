/**
 * Purpose: the three synthetic screenshot scenarios of `/compo advice` and their edge cases, from persisted context
 * through the real service, planner and command rendering. All names and weights are invented.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCompoAdviceResponsePayload } from "../src/commands/Compo";
import { CompoAdviceService } from "../src/services/CompoAdviceService";
import type { CompoOperationalReference } from "../src/services/CompoOperationalReferenceService";
import { classifyCompoWeight, ACTIVE_COMPO_WEIGHT_SCHEME } from "../src/helper/compoWeightScheme";
import { referencePopulation, seededRandom, syntheticRoster, syntheticRosters } from "./helpers/compoCompletionFixture";

const mocks = vi.hoisted(() => ({
  loadActual: vi.fn(),
  prisma: {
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
): Promise<{ names: string[]; text: string }> {
  const service = new CompoAdviceService({ load: async () => reference });
  const advice = await service.readAdvice({ guildId: "guild-1", targetTag: "#PYLQ", mode });
  const payload = await buildCompoAdviceResponsePayload({ advice, client: {} as never });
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
  for (const table of Object.values(mocks.prisma)) table.findMany.mockResolvedValue([]);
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
    expect(text).toMatch(/Would be similar to \d+ of 120 reference rosters/);
    expect(text).toContain("Age 2 day(s) of 14 · 120 real reference rosters");
    expect(text).toContain("Not a matchmaking probability");
    expect(text).not.toMatch(/\d%|match ?rate|Replacement/i);
  });

  it("shows home members away in CWL as a separate hypothetical scenario", async () => {
    mocks.prisma.clanHomeMembershipPeriod.findMany.mockResolvedValue([{ playerTag: "#AWAY" }, { playerTag: "#P0" }, { playerTag: "#GONE" }]);
    mocks.prisma.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#CWL" }]);
    mocks.prisma.playerCurrent.findMany.mockResolvedValue([
      { playerTag: "#AWAY", playerName: "Away Demo", currentClanTag: "#CWL", currentWeight: null },
      { playerTag: "#GONE", playerName: "Gone Demo", currentClanTag: "#ELSEWHERE", currentWeight: 150_000 },
    ]);
    mocks.prisma.fwaPlayerCatalog.findMany.mockResolvedValue([{ playerTag: "#AWAY", latestKnownWeight: 165_000 }]);

    const { text } = await render(eligible);

    expect(text).toContain("If CWL returners come back (hypothetical)");
    expect(text).toContain("Returning: Away Demo");
    expect(text).not.toContain("Gone Demo");
    expect(text).toContain("they may not return");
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
  function war(count: number, status = "RAW") {
    mocks.prisma.trackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ", name: "Demo Clan" }]);
    mocks.prisma.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      { clanTag: "#PYLQ", clanName: "Demo Clan", sourceUpdatedAt: new Date("2026-12-12T00:00:00.000Z") },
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
