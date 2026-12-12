import { beforeEach, describe, expect, it, vi } from "vitest";
import { installLegacyHeatMapRefBucketTargetMock } from "./heatMapRefTestHelpers";

const prismaMock = vi.hoisted(() => ({
  trackedClan: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterCurrent: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterMemberCurrent: {
    findMany: vi.fn(),
  },
  heatMapRef: {
    findMany: vi.fn(),
  },
  heatMapRefBucketTarget: {
    findMany: vi.fn(),
  },
  $queryRaw: vi.fn(),
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import { NativeHeatMapReferencePublicationService } from "../src/services/NativeHeatMapReferencePublicationService";
import {
  CompoWarStateService,
  getCompoWarWeightBucketForTest,
  findHeatMapRefForWeightForTest,
} from "../src/services/CompoWarStateService";
import { computeHeatMapRefContentHash } from "../src/helper/heatMapRefRebuild";

function makeParent(input: {
  clanTag: string;
  clanName: string;
  rosterSize?: number;
  totalEffectiveWeight?: number | null;
  hasUnresolvedWeights?: boolean;
  sourceUpdatedAt?: Date | null;
  observedAt?: Date;
}) {
  return {
    clanTag: input.clanTag,
    clanName: input.clanName,
    opponentTag: null,
    opponentName: null,
    rosterSize: input.rosterSize ?? 50,
    totalRawWeight: input.totalEffectiveWeight ?? 8_100_000,
    totalEffectiveWeight:
      input.totalEffectiveWeight === undefined ? 8_100_000 : input.totalEffectiveWeight,
    hasUnresolvedWeights: input.hasUnresolvedWeights ?? false,
    observedAt: input.observedAt ?? new Date("2026-04-10T17:00:00.000Z"),
    sourceUpdatedAt:
      input.sourceUpdatedAt === undefined
        ? new Date("2026-04-10T16:00:00.000Z")
        : input.sourceUpdatedAt,
    createdAt: new Date("2026-04-10T15:00:00.000Z"),
    updatedAt: new Date("2026-04-10T17:00:00.000Z"),
  };
}

function makeMember(input: {
  clanTag: string;
  position: number;
  townHall: number;
  rawWeight?: number;
  effectiveWeight?: number | null;
}) {
  const rawWeight = input.rawWeight ?? 140000;
  const effectiveWeight =
    input.effectiveWeight === undefined
      ? rawWeight === 0
        ? 145000
        : rawWeight
      : input.effectiveWeight;
  return {
    clanTag: input.clanTag,
    position: input.position,
    playerTag: `#P${input.position}`,
    playerName: `Player ${input.position}`,
    townHall: input.townHall,
    rawWeight,
    effectiveWeight,
    effectiveWeightStatus: rawWeight === 0 ? "FILLED_FROM_LOWER_BLOCK" : "RAW",
    opponentTag: null,
    opponentName: null,
    createdAt: new Date("2026-04-10T15:00:00.000Z"),
    updatedAt: new Date("2026-04-10T17:00:00.000Z"),
  };
}

function makeWeightedMembers(input: {
  clanTag: string;
  counts: {
    th19?: number;
    th18?: number;
    th17?: number;
    th16?: number;
    th15?: number;
    th14?: number;
    th13?: number;
    th12?: number;
    th11?: number;
    th10?: number;
    th9?: number;
    th8OrLower?: number;
  };
  townHall?: number;
  startPosition?: number;
}) {
  let position = input.startPosition ?? 1;
  const townHall = input.townHall ?? 18;
  const members = [
    ...Array.from({ length: input.counts.th19 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 181000,
        effectiveWeight: 181000,
      }),
    ),
    ...Array.from({ length: input.counts.th18 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 175000,
        effectiveWeight: 175000,
      }),
    ),
    ...Array.from({ length: input.counts.th17 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 165000,
        effectiveWeight: 165000,
      }),
    ),
    ...Array.from({ length: input.counts.th16 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 155000,
        effectiveWeight: 155000,
      }),
    ),
    ...Array.from({ length: input.counts.th15 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 145000,
        effectiveWeight: 145000,
      }),
    ),
    ...Array.from({ length: input.counts.th14 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 135000,
        effectiveWeight: 135000,
      }),
    ),
    ...Array.from({ length: input.counts.th13 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 125000,
        effectiveWeight: 125000,
      }),
    ),
    ...Array.from({ length: input.counts.th12 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 119000,
        effectiveWeight: 119000,
      }),
    ),
    ...Array.from({ length: input.counts.th11 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 100000,
        effectiveWeight: 100000,
      }),
    ),
    ...Array.from({ length: input.counts.th10 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 80000,
        effectiveWeight: 80000,
      }),
    ),
    ...Array.from({ length: input.counts.th9 ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 65000,
        effectiveWeight: 65000,
      }),
    ),
    ...Array.from({ length: input.counts.th8OrLower ?? 0 }, () =>
      makeMember({
        clanTag: input.clanTag,
        position: position++,
        townHall,
        rawWeight: 55000,
        effectiveWeight: 55000,
      }),
    ),
  ];
  return members;
}

function makeHeatMapRef(input?: {
  weightMinInclusive?: number;
  weightMaxInclusive?: number;
  th18Count?: number;
  th17Count?: number;
  th16Count?: number;
  th15Count?: number;
  th14Count?: number;
  th13Count?: number;
  th12Count?: number;
  th11Count?: number;
  th10OrLowerCount?: number;
}) {
  return {
    weightMinInclusive: input?.weightMinInclusive ?? 8_000_001,
    weightMaxInclusive: input?.weightMaxInclusive ?? 8_100_000,
    th18Count: input?.th18Count ?? 19,
    th17Count: input?.th17Count ?? 11,
    th16Count: input?.th16Count ?? 7,
    th15Count: input?.th15Count ?? 6,
    th14Count: input?.th14Count ?? 4,
    th13Count: input?.th13Count ?? 2,
    th12Count: input?.th12Count ?? 1,
    th11Count: input?.th11Count ?? 0,
    th10OrLowerCount: input?.th10OrLowerCount ?? 0,
    sourceVersion: "bootstrap-2026-03-17",
    refreshedAt: new Date("2026-03-17T00:00:00.000Z"),
  };
}

describe("CompoWarStateService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installLegacyHeatMapRefBucketTargetMock(prismaMock);
    prismaMock.$queryRaw.mockImplementation(async () => {
      const last = prismaMock.heatMapRef.findMany.mock.results.at(-1);
      const refs = last?.type === "return" ? await last.value : [];
      return [{ value: JSON.stringify({
        version: 1,
        status: "validated",
        blockReasonCode: null,
        reason: null,
        validatedAtIso: "2026-04-12T00:00:00.000Z",
        updatedAtIso: "2026-04-12T00:00:00.000Z",
        contentHash: computeHeatMapRefContentHash(refs as never),
      }) }];
    });
  });

  it("classifies effective-weight boundaries into the expected WAR compo buckets", () => {
    expect(getCompoWarWeightBucketForTest(181000)).toBe("TH19");
    expect(getCompoWarWeightBucketForTest(190000)).toBe("TH19");
    expect(getCompoWarWeightBucketForTest(180000)).toBe("TH18");
    expect(getCompoWarWeightBucketForTest(170000)).toBe("TH17");
    expect(getCompoWarWeightBucketForTest(160000)).toBe("TH16");
    expect(getCompoWarWeightBucketForTest(150000)).toBe("TH15");
    expect(getCompoWarWeightBucketForTest(140000)).toBe("TH14");
    expect(getCompoWarWeightBucketForTest(130000)).toBe("TH13");
    expect(getCompoWarWeightBucketForTest(120000)).toBe("TH12");
    expect(getCompoWarWeightBucketForTest(110000)).toBe("TH11");
    expect(getCompoWarWeightBucketForTest(90000)).toBe("TH10");
    expect(getCompoWarWeightBucketForTest(70000)).toBe("TH9");
    expect(getCompoWarWeightBucketForTest(55000)).toBe("TH8_OR_LOWER");
  });

  it("shows observed TH19 in WAR state while marking all target deltas unknown", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111", name: "Alpha Clan-war" }]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({
        clanTag: "#AAA111",
        clanName: "Alpha Clan-war",
        totalEffectiveWeight: 8_106_000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      ...makeWeightedMembers({
        clanTag: "#AAA111",
        counts: { th19: 1, th18: 18, th17: 11, th16: 7, th15: 6, th14: 4, th13: 2, th12: 1 },
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([
      makeHeatMapRef({ weightMinInclusive: 8_000_001, weightMaxInclusive: 8_200_000 }),
    ]);

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();

    expect(result.stateRows).toEqual([
      ["Clan", "Total", "Missing", "Players", "TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
      ["Alpha Clan", "8,106,000", "0", "50", "1", "?", "?", "?", "?", "?", "?"],
    ]);
    expect(result.contentLines.join("\n")).toContain("TH19=observed count");
  });

  it("marks estimated native comparisons in WAR rows, legend and summary but not direct ones", async () => {
    (prismaMock as unknown as Record<string, unknown>).nativeHeatMapReferenceHead = {};
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#AAA111", name: "Alpha Clan-war" },
      { tag: "#BBB222", name: "Bravo Clan-war" },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({ clanTag: "#AAA111", clanName: "Alpha Clan-war", totalEffectiveWeight: 8_100_000 }),
      makeParent({ clanTag: "#BBB222", clanName: "Bravo Clan-war", totalEffectiveWeight: 8_750_000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      ...makeWeightedMembers({ clanTag: "#AAA111", counts: { th18: 19, th17: 11, th16: 7, th15: 6, th14: 4, th13: 2, th12: 1 } }),
      ...makeWeightedMembers({ clanTag: "#BBB222", counts: { th18: 50 } }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef(), makeHeatMapRef({ weightMinInclusive: 8_700_001, weightMaxInclusive: 8_800_000 })]);
    const bucketIds = ["TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "TH13", "TH12", "TH11", "TH10_OR_LOWER"];
    const counts = [0, 19, 11, 7, 6, 4, 2, 1, 0, 0];
    const target = (bandOrdinal: number, estimated: boolean) => bucketIds.map((bucketId, index) => ({
      bandOrdinal,
      bucketId,
      status: "SUPPORTED" as const,
      targetCount: counts[index]!,
      qualifyingClanCount: estimated ? 2 : 6,
      sampleCount: estimated ? 2 : 6,
      reasonCode: estimated ? "estimated_adjacent_band_interpolation" : null,
    }));
    vi.spyOn(NativeHeatMapReferencePublicationService.prototype, "readCurrent").mockResolvedValue({
      status: "CURRENT",
      informationalOnly: true,
      reason: null,
      generationId: "cmwuba01p0001104anu6a4d6u",
      fenceToken: 1n,
      profileVersion: "native-reference-v3",
      weightScheme: { schemeId: "fwa-defensive-weight", version: "v1", bucketDefinitionVersion: "compo-war-buckets-v1", active: true },
      policyVersion: "native-provisional-v1",
      sampleThreshold: 5,
      evaluationAt: new Date("2026-11-23T00:00:00.000Z"),
      createdAt: new Date("2026-11-23T00:00:00.000Z"),
      bands: [
        { weightMinInclusive: 8_000_001, weightMaxInclusive: 8_100_000 },
        { weightMinInclusive: 8_700_001, weightMaxInclusive: 8_800_000 },
      ],
      targets: [...target(0, true), ...target(1, false)],
    });

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();

    delete (prismaMock as unknown as Record<string, unknown>).nativeHeatMapReferenceHead;
    expect(result.stateRows?.map((row) => row[0])).toEqual(["Clan", "Alpha Clan ~", "Bravo Clan"]);
    const text = result.contentLines.join("\n");
    expect(text).toContain("~ = target estimated from adjacent HeatMapRef bands, not direct evidence (1 clan): Alpha Clan-war");
    expect(text).toContain("2 supported (1 estimated) / 0 UNKNOWN");
  });

  it("classifies representative interior effective weights into the expected WAR compo buckets", () => {
    expect(getCompoWarWeightBucketForTest(175000)).toBe("TH18");
    expect(getCompoWarWeightBucketForTest(165000)).toBe("TH17");
    expect(getCompoWarWeightBucketForTest(145000)).toBe("TH15");
    expect(getCompoWarWeightBucketForTest(119000)).toBe("TH12");
    expect(getCompoWarWeightBucketForTest(100000)).toBe("TH11");
    expect(getCompoWarWeightBucketForTest(80000)).toBe("TH10");
    expect(getCompoWarWeightBucketForTest(65000)).toBe("TH9");
    expect(getCompoWarWeightBucketForTest(1000)).toBe("TH8_OR_LOWER");
  });

  it("accounts for every tracked clan in the WAR overview with mixed and missing snapshot coverage", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#AAA111", name: "Alpha Clan-war" },
      { tag: "#BBB222", name: "Bravo Clan-war" },
      { tag: "#CCC333", name: "Charlie Clan-war" },
      { tag: "#DDD444", name: "Delta Clan-war" },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({ clanTag: "#AAA111", clanName: "Alpha Clan-war", totalEffectiveWeight: 8_100_000 }),
      makeParent({ clanTag: "#BBB222", clanName: "Bravo Clan-war", rosterSize: 30, totalEffectiveWeight: 4_000_000 }),
      makeParent({ clanTag: "#CCC333", clanName: "Charlie Clan-war", totalEffectiveWeight: null, hasUnresolvedWeights: true }),
    ]);
    const alpha = makeWeightedMembers({
      clanTag: "#AAA111",
      counts: { th18: 19, th17: 11, th16: 7, th15: 6, th14: 4, th13: 2, th12: 1 },
    });
    // Three of Alpha's weights are estimates filled from a lower block.
    const alphaWithEstimates = alpha.map((member, index) =>
      index < 3 ? { ...member, rawWeight: 0, effectiveWeightStatus: "FILLED_FROM_LOWER_BLOCK" } : member,
    );
    const bravo = Array.from({ length: 30 }, (_, index) =>
      makeMember({ clanTag: "#BBB222", position: index + 1, townHall: 15, rawWeight: 140000 }),
    );
    const charlie = Array.from({ length: 50 }, (_, index) => ({
      ...makeMember({ clanTag: "#CCC333", position: index + 1, townHall: 15, rawWeight: index < 2 ? 0 : 140000, effectiveWeight: index < 2 ? null : 140000 }),
      effectiveWeightStatus: index < 2 ? "UNRESOLVED_TRAILING_ZERO" : "RAW",
    }));
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      ...alphaWithEstimates,
      ...bravo,
      ...charlie,
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef()]);

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();
    const text = result.contentLines.join("\n");

    // Every tracked clan appears, including the one with no snapshot.
    for (const name of ["Alpha Clan", "Bravo Clan", "Charlie Clan", "Delta Clan"]) {
      expect(text).toContain(`**${name}**`);
    }
    expect(text).toContain("3 of 4 tracked clans have a snapshot");
    expect(text).toContain("1 clan without a war roster snapshot: Delta Clan");
    expect(text).toContain("**Delta Clan** no war roster snapshot");
    // Snapshot coverage is reported separately from table eligibility.
    expect(text).toContain("**Bravo Clan** war roster 30 players");
    expect(text).toContain("not in table: roster size 30/50");
    expect(text).toContain("**Charlie Clan** war roster 50 players · effective weight ? · 2 unresolved weights");
    expect(text).toContain("3 estimated (filled from lower block)");
    // Raw-missing is estimated evidence, not unresolved; war positions are never vacancies.
    expect(text).not.toMatch(/open slot(s)? in|\d+ members|vacanc/i);
    expect(text).toContain("not physical clan members or open slots");
    // The detailed table and its eligibility are unchanged.
    expect(result.renderableClanTags).toEqual(["#AAA111"]);
    expect(result.stateRows?.length).toBe(2);
  });

  it("builds DB-backed mode:war rows from effective-weight buckets with corrected HeatMapRef band targets", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111", name: "Alpha Clan-war" }]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({
        clanTag: "#AAA111",
        clanName: "Alpha Clan-war",
        totalEffectiveWeight: 8_100_000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      ...makeWeightedMembers({
        clanTag: "#AAA111",
        counts: { th18: 19, th17: 11, th16: 7, th15: 6, th14: 4, th13: 2, th12: 1 },
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef()]);

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();

    expect(result.renderableClanTags).toEqual(["#AAA111"]);
    expect(result.trackedClanTags).toEqual(["#AAA111"]);
    expect(result.stateRows).toEqual([
      ["Clan", "Total", "Missing", "Players", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
      ["Alpha Clan", "8,100,000", "0", "50", "0", "0", "0", "0", "0", "0"],
    ]);
    expect(result.contentLines[0]).toContain("WAR · refreshed");
    expect(result.contentLines.some((line) => line.includes("Columns: Total=effective weight"))).toBe(true);
  });

  it("keeps a TH18-only WAR roster factual while marking retained blocked targets unknown", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111", name: "Alpha Clan-war" }]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({ clanTag: "#AAA111", clanName: "Alpha Clan-war", totalEffectiveWeight: 8_100_000 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      ...makeWeightedMembers({
        clanTag: "#AAA111",
        counts: { th18: 19, th17: 11, th16: 7, th15: 6, th14: 4, th13: 2, th12: 1 },
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef()]);
    prismaMock.$queryRaw.mockResolvedValue([
      {
        value: JSON.stringify({
          version: 1,
          status: "blocked",
          blockReasonCode: "th19_integrity",
          reason: "TH19 evidence",
          validatedAtIso: "2026-04-12T00:00:00.000Z",
          updatedAtIso: "2026-04-12T01:00:00.000Z",
          contentHash: null,
        }),
      },
    ]);

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState("guild-1");

    expect(result.renderableClanTags).toEqual(["#AAA111"]);
    expect(result.stateRows?.[1]?.slice(-6)).toEqual(["?", "?", "?", "?", "?", "?"]);
    expect(result.contentLines.join(" ")).toContain("retained historical data");
  });

  it("derives WAR deltas from effective-weight buckets instead of literal town halls", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111", name: "Alpha Clan-war" }]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({
        clanTag: "#AAA111",
        clanName: "Alpha Clan-war",
        totalEffectiveWeight: 8_100_000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      ...makeWeightedMembers({
        clanTag: "#AAA111",
        townHall: 18,
        counts: { th18: 19, th17: 11, th16: 7, th15: 6, th14: 4, th13: 2, th12: 1 },
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef()]);

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();

    expect(result.stateRows).toEqual([
      ["Clan", "Total", "Missing", "Players", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
      ["Alpha Clan", "8,100,000", "0", "50", "0", "0", "0", "0", "0", "0"],
    ]);
  });

  it("resolves corrected HeatMapRef bands at representative totals and boundaries", () => {
    const refs = [
      makeHeatMapRef({
        weightMinInclusive: 7_300_001,
        weightMaxInclusive: 7_400_000,
      }),
      makeHeatMapRef({
        weightMinInclusive: 7_400_001,
        weightMaxInclusive: 7_500_000,
      }),
      makeHeatMapRef({
        weightMinInclusive: 7_600_001,
        weightMaxInclusive: 7_700_000,
        th18Count: 10,
        th17Count: 9,
      }),
      makeHeatMapRef({
        weightMinInclusive: 8_000_001,
        weightMaxInclusive: 8_100_000,
      }),
      makeHeatMapRef({
        weightMinInclusive: 8_100_001,
        weightMaxInclusive: 8_200_000,
        th18Count: 24,
        th17Count: 9,
        th16Count: 7,
        th15Count: 5,
        th14Count: 3,
        th13Count: 1,
        th12Count: 1,
      }),
      makeHeatMapRef({
        weightMinInclusive: 8_200_001,
        weightMaxInclusive: 8_300_000,
        th18Count: 24,
        th17Count: 9,
        th16Count: 7,
        th15Count: 5,
        th14Count: 3,
        th13Count: 1,
        th12Count: 1,
      }),
      makeHeatMapRef({
        weightMinInclusive: 8_300_001,
        weightMaxInclusive: 8_400_000,
        th18Count: 24,
        th17Count: 9,
        th16Count: 7,
        th15Count: 5,
        th14Count: 3,
        th13Count: 1,
        th12Count: 1,
      }),
      makeHeatMapRef({
        weightMinInclusive: 8_400_001,
        weightMaxInclusive: 9_999_999,
        th18Count: 24,
        th17Count: 9,
        th16Count: 7,
        th15Count: 5,
        th14Count: 3,
        th13Count: 1,
        th12Count: 1,
      }),
    ];

    expect(findHeatMapRefForWeightForTest(refs, 7_429_000)).toMatchObject({
      weightMinInclusive: 7_400_001,
      weightMaxInclusive: 7_500_000,
    });
    expect(findHeatMapRefForWeightForTest(refs, 7_659_000)).toMatchObject({
      weightMinInclusive: 7_600_001,
      weightMaxInclusive: 7_700_000,
    });
    expect(findHeatMapRefForWeightForTest(refs, 8_100_000)).toMatchObject({
      weightMinInclusive: 8_000_001,
      weightMaxInclusive: 8_100_000,
    });
    expect(findHeatMapRefForWeightForTest(refs, 8_109_000)).toMatchObject({
      weightMinInclusive: 8_100_001,
      weightMaxInclusive: 8_200_000,
    });
  });

  it("returns honest no-renderable output when roster size is below 50", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111", name: "Alpha Clan" }]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({ clanTag: "#AAA111", clanName: "Alpha Clan", rosterSize: 45 }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue(
      makeWeightedMembers({
        clanTag: "#AAA111",
        counts: { th14: 45 },
      }),
    );
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef()]);

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();

    expect(result.stateRows).toBeNull();
    expect(result.trackedClanTags).toEqual(["#AAA111"]);
    expect(result.contentLines.join("\n")).toContain("roster size 45/50");
    expect(result.contentLines.join("\n")).toContain(
      "No DB-backed WAR roster snapshots are currently renderable.",
    );
  });

  it("rejects unresolved or missing-band snapshots instead of rendering bad data", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#AAA111", name: "Alpha Clan" },
      { tag: "#BBB222", name: "Bravo Clan" },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({
        clanTag: "#AAA111",
        clanName: "Alpha Clan",
        hasUnresolvedWeights: true,
      }),
      makeParent({
        clanTag: "#BBB222",
        clanName: "Bravo Clan",
        totalEffectiveWeight: 8_100_001,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      ...makeWeightedMembers({
        clanTag: "#AAA111",
        counts: { th14: 50 },
      }),
      ...makeWeightedMembers({
        clanTag: "#BBB222",
        counts: { th14: 50 },
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef()]);

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();

    expect(result.stateRows).toBeNull();
    expect(result.trackedClanTags).toEqual(["#AAA111", "#BBB222"]);
    expect(result.contentLines.join("\n")).toContain("Alpha Clan (unresolved effective weights)");
    expect(result.contentLines.join("\n")).toContain("Bravo Clan (missing HeatMapRef band)");
  });

  it("refreshes only tracked-clan war-roster scopes through the feed-backed path", async () => {
    const runTracked = vi.fn().mockResolvedValue({});
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#AAA111", name: "Alpha Clan" },
      { tag: "#BBB222", name: "Bravo Clan" },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany
      .mockResolvedValueOnce([makeParent({ clanTag: "#AAA111", clanName: "Alpha Clan" })])
      .mockResolvedValueOnce([makeParent({ clanTag: "#AAA111", clanName: "Alpha Clan" })]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany
      .mockResolvedValueOnce(makeWeightedMembers({ clanTag: "#AAA111", counts: { th14: 50 } }))
      .mockResolvedValueOnce(makeWeightedMembers({ clanTag: "#AAA111", counts: { th14: 50 } }));
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef()]);

    await new CompoWarStateService({ runTracked } as any).refreshState();

    expect(runTracked).toHaveBeenCalledTimes(2);
    expect(runTracked).toHaveBeenCalledWith("war-roster", "#AAA111");
    expect(runTracked).toHaveBeenCalledWith("war-roster", "#BBB222");
  });

  it("collapses TH13-and-lower display deltas from lower effective-weight buckets", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111", name: "Alpha Clan-war" }]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({
        clanTag: "#AAA111",
        clanName: "Alpha Clan-war",
        totalEffectiveWeight: 8_100_000,
      }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      ...makeWeightedMembers({
        clanTag: "#AAA111",
        counts: { th18: 19, th17: 11, th16: 7, th15: 6, th14: 4, th11: 1, th10: 1, th9: 1 },
      }),
    ]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef()]);

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();

    expect(result.stateRows).toEqual([
      ["Clan", "Total", "Missing", "Players", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
      ["Alpha Clan", "8,100,000", "0", "50", "0", "0", "0", "0", "0", "0"],
    ]);
  });

  it("keeps WAR factual rows and warns when the normalized target query fails", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111", name: "Alpha Clan" }]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      makeParent({ clanTag: "#AAA111", clanName: "Alpha Clan" }),
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue(
      makeWeightedMembers({ clanTag: "#AAA111", counts: { th14: 50 } }),
    );
    prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef()]);
    prismaMock.heatMapRefBucketTarget.findMany.mockRejectedValueOnce(
      new Error("normalized child unavailable"),
    );

    const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();

    expect(result.stateRows).not.toBeNull();
    expect(result.stateRows?.[1]?.[0]).toBe("Alpha Clan");
    expect(result.contentLines.join("\n")).toContain("normalized target evidence could not be read");
    expect(result.contentLines.join("\n")).toContain("Reference warning:");
  });

  describe("non-v1 active weight scheme with an available legacy reference", () => {
    async function loadWarWithScheme(variant: "th20-th21" | "moved-boundaries") {
      vi.resetModules();
      const actual = await vi.importActual<typeof import("../src/helper/compoWeightScheme")>("../src/helper/compoWeightScheme");
      const v1 = actual.COMPO_WEIGHT_SCHEME_V1;
      const scheme = actual.createCompoWeightScheme({
        schemeId: "fwa-defensive-weight",
        version: `${variant}-synthetic`,
        bucketDefinitionVersion: `compo-war-buckets-${variant}-synthetic`,
        optionalDisplayGroupIds: variant === "th20-th21" ? ["TH21", "TH20", "TH19"] : ["TH19"],
        bands: variant === "th20-th21"
          ? [
              { bucket: "TH21", minInclusive: 201000, maxInclusive: 210000 },
              { bucket: "TH20", minInclusive: 191000, maxInclusive: 200000 },
              ...v1.bands,
            ]
          : v1.bands.map((band) =>
              band.bucket === "TH19" ? { ...band, minInclusive: 186000 }
                : band.bucket === "TH18" ? { ...band, maxInclusive: 185000 }
                : band),
      });
      vi.doMock("../src/helper/compoWeightScheme", () => ({
        ...actual,
        ACTIVE_COMPO_WEIGHT_SCHEME: scheme,
        COMPO_WEIGHT_SCHEME_REGISTRY: [v1, scheme],
      }));
      return import("../src/services/CompoWarStateService");
    }

    function seed(weights: number[]) {
      prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#AAA111", name: "Alpha Clan-war" }]);
      prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
        makeParent({ clanTag: "#AAA111", clanName: "Alpha Clan-war", totalEffectiveWeight: 8_100_000 }),
      ]);
      prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue(
        weights.map((weight, index) => makeMember({ clanTag: "#AAA111", position: index + 1, townHall: 18, rawWeight: weight, effectiveWeight: weight })),
      );
      // A validated legacy reference covering the roster total.
      prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef({ th15Count: 50 })]);
    }

    it("includes observed TH20/TH21 buckets and marks legacy deltas UNKNOWN", async () => {
      const { CompoWarStateService } = await loadWarWithScheme("th20-th21");
      seed([...Array(3).fill(205000), ...Array(5).fill(195000), ...Array(42).fill(150000)]);
      const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();
      expect(result.stateRows).toEqual([
        ["Clan", "Total", "Missing", "Players", "TH21", "TH20", "TH19", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
        ["Alpha Clan", "8,100,000", "0", "50", "3", "5", "0", "?", "?", "?", "?", "?", "?"],
      ]);
      expect(result.contentLines.join("\n")).toContain("incompatible with the active weight scheme");
    });

    it("does not compare counts classified under changed boundaries with legacy targets", async () => {
      const { CompoWarStateService } = await loadWarWithScheme("moved-boundaries");
      seed([186500, ...Array(49).fill(183000)]);
      prismaMock.heatMapRef.findMany.mockResolvedValue([makeHeatMapRef({ th18Count: 49, th15Count: 1 })]);
      const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();
      expect(result.stateRows?.[1]).toEqual(["Alpha Clan", "8,100,000", "0", "50", "1", "?", "?", "?", "?", "?", "?"]);
    });

    it("keeps weights outside every active range UNKNOWN (clan withheld, not guessed)", async () => {
      const { CompoWarStateService } = await loadWarWithScheme("th20-th21");
      seed([200500, ...Array(49).fill(150000)]);
      const result = await new CompoWarStateService({ runTracked: vi.fn() } as any).readState();
      expect(result.renderableClanTags).toEqual([]);
      expect(result.contentLines.join("\n")).toContain("unresolved effective weights");
    });
  });
});
