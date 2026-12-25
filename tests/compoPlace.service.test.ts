import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbedBuilder, MessageFlags } from "discord.js";
import { Compo, FindClan } from "../src/commands/Compo";
import { GoogleSheetsService } from "../src/services/GoogleSheetsService";
import { InactiveWarService } from "../src/services/InactiveWarService";
import { FwaClanMembersSyncService } from "../src/services/fwa-feeds/FwaClanMembersSyncService";
import { CompoOperationalReferenceService } from "../src/services/CompoOperationalReferenceService";
import { CompoReplacementService } from "../src/services/CompoReplacementService";
import { WarPlanViolationHistoryService } from "../src/services/WarPlanViolationHistoryService";
import { resolveActualCompoWeight } from "../src/helper/compoActualWeight";
import {
  computeClanMembersSnapshotHash,
  toPersistedClanMembersSnapshotRow,
} from "../src/services/fwa-feeds/clanMembersSnapshot";
import { ladderReference, LADDER } from "./helpers/compoPlacementFixture";

const prismaMock = vi.hoisted(() => ({
  trackedClan: {
    findMany: vi.fn(),
  },
  clanRecruitmentProfile: {
    findMany: vi.fn(),
  },
  fwaFeedSyncState: {
    findMany: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
  },
  externalPlayerWeightCurrent: {
    findMany: vi.fn(),
  },
  // Still read by the shared ACTUAL context loader; placement itself never ranks against it.
  heatMapRef: {
    findMany: vi.fn(),
  },
  heatMapRefBucketTarget: {
    findMany: vi.fn(),
  },
  $queryRaw: vi.fn(),
  clanHomeMembershipPeriod: {
    findMany: vi.fn(),
  },
  cwlTrackedClan: {
    findMany: vi.fn(),
  },
  weightInputDeferment: {
    findMany: vi.fn(),
  },
  clanWarHistory: {
    findMany: vi.fn(),
  },
  playerLink: {
    findMany: vi.fn(),
  },
  playerActivity: {
    findMany: vi.fn(),
  },
  fillerAccount: {
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import { CompoPlaceService } from "../src/services/CompoPlaceService";

function makeTrackedClan(tag: string, name: string, shortName: string | null = null) {
  return {
    tag,
    name,
    shortName,
  };
}

function bucketWeight(bucket: string): number {
  if (bucket === "TH18") return 175000;
  if (bucket === "TH17") return 165000;
  if (bucket === "TH16") return 155000;
  if (bucket === "TH15") return 145000;
  if (bucket === "TH14") return 135000;
  if (bucket === "TH13") return 125000;
  if (bucket === "TH12") return 115000;
  if (bucket === "TH11") return 100000;
  if (bucket === "TH10") return 80000;
  if (bucket === "TH9") return 65000;
  return 55000;
}

function validPlayerTag(index: number): string {
  const digits = ["0", "2", "8", "9"];
  let value = Math.max(0, Math.trunc(index));
  let suffix = "";
  do {
    suffix = digits[value % 4] + suffix;
    value = Math.floor(value / 4);
  } while (value > 0);
  return `#P${suffix.padStart(6, "0")}`;
}

function serializedDiscordEmbedCharacterCount(embed: ReturnType<EmbedBuilder["toJSON"]>): number {
  return (embed.title?.length ?? 0)
    + (embed.description?.length ?? 0)
    + (embed.footer?.text?.length ?? 0)
    + (embed.author?.name?.length ?? 0)
    + (embed.fields ?? []).reduce(
      (sum, field) => sum + field.name.length + field.value.length,
      0,
    );
}

function makeCurrentMembers(input: {
  clanTag: string;
  counts: Partial<
    Record<
      "TH18" | "TH17" | "TH16" | "TH15" | "TH14" | "TH13" | "TH12" | "TH11" | "TH10" | "TH9" | "TH8_OR_LOWER",
      number
    >
  >;
  startIndex?: number;
  sourceSyncedAt?: Date;
  townHall?: number;
}) {
  const sourceSyncedAt = input.sourceSyncedAt ?? new Date("2026-04-10T16:30:00.000Z");
  const rows: Array<{
    clanTag: string;
    playerTag: string;
    weight: number;
    sourceSyncedAt: Date;
    townHall: number;
  }> = [];
  let index = input.startIndex ?? 1;
  for (const [bucket, count] of Object.entries(input.counts)) {
    for (let current = 0; current < (count ?? 0); current += 1) {
      rows.push({
        clanTag: input.clanTag,
        playerTag: validPlayerTag(index),
        playerName: "Player " + index,
        weight: bucketWeight(bucket),
        sourceSyncedAt,
        townHall: input.townHall ?? 18,
      });
      index += 1;
    }
  }
  return rows;
}

function makeZeroWeightMember(input: {
  clanTag: string;
  playerTag: string;
  sourceSyncedAt?: Date;
  townHall?: number;
}) {
  return {
    clanTag: input.clanTag,
    playerTag: input.playerTag,
    weight: 0,
    sourceSyncedAt: input.sourceSyncedAt ?? new Date("2026-04-10T16:30:00.000Z"),
    townHall: input.townHall ?? 18,
  };
}

function hashCurrentRows(rows: Array<Record<string, unknown>>): string {
  return computeClanMembersSnapshotHash(
    rows.map((row) => toPersistedClanMembersSnapshotRow({
      clanTag: String(row.clanTag),
      playerTag: String(row.playerTag),
      ...row,
    })),
  );
}

function field(result: { embeds: EmbedBuilder[] }, name: string): string {
  const all = result.embeds.flatMap((embed) => embed.toJSON().fields ?? []);
  const alias = name === "Best options" ? "Recommended" : name;
  return all
    .filter((entry) => entry.name === name || entry.name.startsWith(`${name} `))
    .concat(alias !== name ? all.filter((entry) => entry.name.startsWith(alias)) : [])
    .map((entry) => entry.value)
    .join("\n");
}

/** A full persisted roster in the fixture ladder shape. */
function ladderMembers(clanTag: string, startIndex: number, weights: readonly number[] = LADDER) {
  return weights.map((weight, offset) => ({
    clanTag,
    playerTag: validPlayerTag(startIndex + offset),
    playerName: `Player ${startIndex + offset}`,
    role: "member",
    weight,
    townHall: 18,
    sourceSyncedAt: new Date("2026-05-20T12:00:00.000Z"),
  }));
}

describe("CompoPlaceService", () => {
  beforeEach(() => {
    // Only the clock: the evaluator yields with setImmediate between clans.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-20T12:00:00.000Z"));
    vi.restoreAllMocks();
    prismaMock.trackedClan.findMany.mockReset();
    prismaMock.clanRecruitmentProfile.findMany.mockReset().mockResolvedValue([]);
    prismaMock.fwaFeedSyncState.findMany.mockReset();
    prismaMock.fwaClanMemberCurrent.findMany.mockReset();
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockReset();
    prismaMock.fwaPlayerCatalog.findMany.mockReset();
    prismaMock.playerCurrent.findMany.mockReset();
    prismaMock.externalPlayerWeightCurrent.findMany.mockReset().mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockReset();
    prismaMock.clanWarHistory.findMany.mockReset();
    prismaMock.playerLink.findMany.mockReset();
    prismaMock.playerActivity.findMany.mockReset();
    prismaMock.fillerAccount.findMany.mockReset();
    prismaMock.heatMapRef.findMany.mockReset().mockResolvedValue([]);
    prismaMock.heatMapRefBucketTarget.findMany.mockReset().mockResolvedValue([]);
    prismaMock.$queryRaw.mockReset().mockResolvedValue([]);
    prismaMock.clanHomeMembershipPeriod.findMany.mockReset().mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockReset().mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.clanWarHistory.findMany.mockResolvedValue([]);
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.playerActivity.findMany.mockResolvedValue([]);
    prismaMock.fillerAccount.findMany.mockResolvedValue([]);
    prismaMock.fwaFeedSyncState.findMany.mockImplementation(async (args: any) => {
      const memberResult = prismaMock.fwaClanMemberCurrent.findMany.mock.results.at(-1);
      const rows = memberResult?.type === "return" ? await memberResult.value : [];
      const countByClan = new Map<string, number>();
      for (const row of rows as Array<{ clanTag: string }>) {
        countByClan.set(row.clanTag, (countByClan.get(row.clanTag) ?? 0) + 1);
      }
      return (args?.where?.scopeKey?.in ?? []).map((scopeKey: string) => ({
        scopeKey,
        lastAttemptAt: new Date("2026-05-20T12:00:00.000Z"),
        lastSuccessAt: new Date("2026-05-20T12:00:00.000Z"),
        lastStatus: "SUCCESS",
        lastRowCount: countByClan.get(scopeKey) ?? 0,
        lastChangedRowCount: countByClan.get(scopeKey) ?? 0,
        lastContentHash: hashCurrentRows(
          (rows as Array<Record<string, unknown>>).filter((row) => row.clanTag === scopeKey),
        ),
      }));
    });
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(CompoOperationalReferenceService.prototype, "load").mockResolvedValue(ladderReference());
    vi.spyOn(InactiveWarService.prototype, "listInactiveWarPlayers").mockResolvedValue({
      results: [],
      trackedTags: [],
      trackedNameByTag: new Map(),
      trackedBadgeByTag: new Map(),
      warnings: [],
      diagnosticNote: null,
    } as Awaited<ReturnType<InactiveWarService["listInactiveWarPlayers"]>>);
  });

  it.each([100000, 145000, 181000])("says there is no evidence with no tracked clans for %s", async (weight) => {
    const result = await new CompoPlaceService().readPlace(weight, "TH15", "guild-1");

    expect(result.content).toBe("**Not enough evidence:** no tracked clans are available to evaluate.");
    expect(field(result, "Factual observations")).toBe("UNKNOWN — no tracked clans configured");
    expect(result.candidateCount).toBe(0);
    expect(CompoOperationalReferenceService.prototype.load).not.toHaveBeenCalled();
  });

  it("keeps persisted facts visible while recommendations are not enabled", async () => {
    vi.mocked(CompoOperationalReferenceService.prototype.load).mockResolvedValue({
      status: "UNAVAILABLE",
      reason: "not_activated",
      ageDays: null,
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan("#AAA111", "Alpha Clan")]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      makeCurrentMembers({ clanTag: "#AAA111", counts: { TH15: 1 } }),
    );

    const result = await new CompoPlaceService().readPlace(145000, "TH15", "guild-1");

    expect(field(result, "Factual observations")).toContain("1/50 · observed 1 TH15-weight");
    expect(field(result, "Recommendations unavailable")).toContain("not been enabled");
    expect(field(result, "Possible replacements")).toBe("");
    expect(result.content).toContain("**Not enough evidence**");
    expect(result.recommendedCount).toBe(0);
    expect(prismaMock.clanRecruitmentProfile.findMany).not.toHaveBeenCalled();
  });

  it("does not turn an absent persisted roster into 50 factual vacancies", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan("#AAA111", "Alpha Clan")]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue([]);

    const result = await new CompoPlaceService().readPlace(175000, "TH18", "guild-1");

    expect(result.vacancyCount).toBe(0);
    expect(JSON.stringify(result.embeds.map((embed) => embed.toJSON()))).toContain("member list not proven current");
    expect(result.vacancyCount).toBe(0);
  });

  it("keeps stale roster rows factual but withholds exact vacancies and target eligibility", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      makeCurrentMembers({ clanTag: "#AAA111", counts: { TH18: 1 } }),
    );
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue([{
      scopeKey: "#AAA111",
      lastAttemptAt: new Date("2026-05-20T11:00:00.000Z"),
      lastSuccessAt: new Date("2026-04-01T12:00:00.000Z"),
      lastStatus: "SUCCESS",
      lastRowCount: 1,
      lastChangedRowCount: 1,
      lastContentHash: hashCurrentRows(makeCurrentMembers({ clanTag: "#AAA111", counts: { TH18: 1 } })),
    }]);

    const result = await new CompoPlaceService().readPlace(175000, "TH18", "guild-1");
    expect(JSON.stringify(result.embeds.map((embed) => embed.toJSON()))).toContain("member list not proven current (stale)");
    expect(result.eligibleClanTags).toEqual([]);
    expect(result.vacancyCount).toBe(0);
  });

  it("keeps contradictory sync row counts factual but ineligible", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      makeCurrentMembers({ clanTag: "#AAA111", counts: { TH18: 2 } }),
    );
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue([{
      scopeKey: "#AAA111",
      lastAttemptAt: new Date("2026-05-20T11:00:00.000Z"),
      lastSuccessAt: new Date("2026-05-20T11:00:00.000Z"),
      lastStatus: "NOOP",
      lastRowCount: 1,
      lastChangedRowCount: 0,
      lastContentHash: "contradictory-fixture-hash",
    }]);

    const result = await new CompoPlaceService().readPlace(175000, "TH18", "guild-1");
    expect(JSON.stringify(result.embeds.map((embed) => embed.toJSON()))).toContain("member list not proven current");
    expect(result.eligibleClanTags).toEqual([]);
  });

  it.each([50, 100])("bounds serialized placement payloads for %s tracked clans", async (clanCount) => {
    const tracked = Array.from({ length: clanCount }, (_, index) => ({
      tag: `#C${String(index).padStart(7, "0")}`,
      name: `Clan ${index} with a deliberately long representative display name`,
      shortName: null,
    }));
    prismaMock.trackedClan.findMany.mockResolvedValue(tracked);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      tracked.map((clan, index) => ({
        clanTag: clan.tag,
        playerTag: validPlayerTag(index + 1),
        playerName: `Player ${index}`,
        weight: 175000,
        townHall: 18,
        sourceSyncedAt: new Date("2026-05-20T12:00:00.000Z"),
      })),
    );

    const result = await new CompoPlaceService().readPlace(175000, "TH18", "guild-1");
    const payloads = result.embeds.map((embed) => embed.toJSON());
    expect(payloads.length).toBeGreaterThan(0);
    expect(payloads.length).toBeLessThanOrEqual(10);
    expect(payloads.every((embed) => (embed.fields?.length ?? 0) <= 25)).toBe(true);
    expect(payloads.every((embed) =>
      (embed.fields ?? []).every((field) => (field.value?.length ?? 0) <= 1024),
    )).toBe(true);
    expect(payloads.every((embed) => serializedDiscordEmbedCharacterCount(embed) <= 6000)).toBe(true);
    for (const mode of ["Recommended", "Composition", "Blacklist", "Inactivity + compo"]) {
      expect(result.pageLabels?.some((label) => label.startsWith(mode))).toBe(true);
    }
  });

  it("counts observations in the incoming account's own band, not its grouped column", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan("#AAA111", "Alpha Clan")]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      ladderMembers("#AAA111", 1, [125000, 115000, 100000, 65000]),
    );

    const result = await new CompoPlaceService().readPlace(125000, "<=TH13", "guild-1");

    expect(result.pageLabels?.filter((label) => label === "Recommended")).toHaveLength(1);
    for (const mode of ["Composition", "Blacklist", "Inactivity + compo"]) {
      expect(result.pageLabels?.some((label) => label.startsWith(mode))).toBe(true);
    }
  });

  it("pages a large alliance with recommendations without exceeding a message limit or dropping a clan", async () => {
    const tracked = Array.from({ length: 300 }, (_, index) => ({
      tag: `#C${String(index).padStart(7, "0")}`,
      name: `Clan ${index} with a deliberately long representative display name`,
      shortName: null,
    }));
    prismaMock.trackedClan.findMany.mockResolvedValue(tracked);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      tracked.flatMap((clan, index) => ladderMembers(clan.tag, index + 1, [175000])),
    );
    // Scoring cost is covered elsewhere; every clan here carries a recommendation line.
    const clans = tracked.map((clan) => ({
      clanTag: clan.tag,
      clanName: clan.name,
      shortName: null,
      membership: "confirmed" as const,
      memberCount: 1,
      vacancyCount: 49,
      availability: "vacancy" as const,
      basis: "evidence" as const,
      unverifiedAbsentees: null,
      verdict: "fits" as const,
      vacancy: { beforeScore: 1, afterScore: 1, retainedShare: 1 },
      returners: null,
      baseline: null,
      swaps: [],
      targetEvidence: { actual: { TH18: 0 }, target: { TH18: 1 } },
    }));
    const placement = {
      evaluate: async () => ({
        incomingWeight: 175000,
        incomingBucket: "TH18",
        reference: { status: "ELIGIBLE" as const, ageDays: 2, rosterCount: 10 },
        outcome: "eligible" as const,
        clans,
      }),
    };

    const result = await new CompoPlaceService(placement).readPlace(175000, "TH18", "guild-1");
    const pages = result.embeds.map((embed) => embed.toJSON());

    expect(pages.length).toBeGreaterThanOrEqual(4);
    expect(pages.every((page) => serializedDiscordEmbedCharacterCount(page) <= 6000)).toBe(true);
    expect(pages.every((page) => (page.fields?.length ?? 0) <= 25)).toBe(true);
    const recommendationText = pages.filter((page) => page.description?.includes("Recommended"))
      .flatMap((page) => page.fields ?? []).map((field) => field.value).join("\n");
    expect(recommendationText.match(/49 open/g) ?? []).toHaveLength(tracked.length);
    expect(result.pageLabels?.filter((label) => label.startsWith("Recommended")).length).toBeGreaterThan(1);
    expect(result.pageLabels?.some((label) => label.startsWith("Composition"))).toBe(true);
    expect(result.pageLabels?.some((label) => label.startsWith("Blacklist"))).toBe(true);
    expect(result.pageLabels?.some((label) => label.startsWith("Inactivity + compo"))).toBe(true);
    expect(result.pageLabels?.filter((label) => label.startsWith("Composition")).length).toBeGreaterThan(1);
    expect(result.pageLabels?.filter((label) => label.startsWith("Inactivity + compo")).length).toBeGreaterThan(1);
    for (const mode of ["Composition", "Inactivity + compo"]) {
      const modeText = pages.filter((page) => page.description?.includes(mode))
        .flatMap((page) => page.fields ?? []).map((field) => field.value).join("\n");
      expect(modeText.match(mode === "Composition" ? /compo -1/g : /target -1/g) ?? []).toHaveLength(tracked.length);
    }
  });

  it("ranks persisted clans from one shared result without any sheet service", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan-actual"),
      makeTrackedClan("#BBB222", "Bravo Clan-actual"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      ...ladderMembers("#AAA111", 1),
      ...ladderMembers("#BBB222", 100, LADDER.filter((_, rank) => rank !== 25)),
    ]);
    const getCompoLinkedSheetSpy = vi.spyOn(GoogleSheetsService.prototype, "getCompoLinkedSheet");
    const readCompoLinkedValuesSpy = vi.spyOn(GoogleSheetsService.prototype, "readCompoLinkedValues");

    const result = await new CompoPlaceService().readPlace(155000, "TH16", "guild-1");

    expect(getCompoLinkedSheetSpy).not.toHaveBeenCalled();
    expect(readCompoLinkedValuesSpy).not.toHaveBeenCalled();
    expect(CompoOperationalReferenceService.prototype.load).toHaveBeenCalledTimes(1);
    expect(result.content).toBe("");
    expect(result.trackedClanTags).toEqual(["#AAA111", "#BBB222"]);
    expect(result.eligibleClanTags.sort()).toEqual(["#AAA111", "#BBB222"]);
    expect(result).toMatchObject({ candidateCount: 2, recommendedCount: 1, vacancyCount: 1, compositionCount: 0 });
    const description = result.embeds[0]?.toJSON().description ?? "";
    expect(description).toContain("**155,000**");
    expect(description).toContain("TH16");
    expect(description).not.toContain("RAW Data last refreshed:");
    expect(field(result, "Best options")).toContain("1 open");
    expect(field(result, "Replacements - full clans")).toBe("");
    expect(JSON.stringify(result.embeds.map((embed) => embed.toJSON()))).not.toContain("Player ");
    expect(result.pageLabels?.slice(0, 4)).toEqual([
      "Recommended", "Composition", "Blacklist", "Inactivity + compo",
    ]);
    expect(result.embeds.map((embed) => embed.toJSON().description?.split(" · ").slice(-2, -1)[0])).toEqual([
      "Recommended", "Composition", "Blacklist", "Inactivity + compo",
    ]);
    expect(field(result, "Type not configured")).toContain("**Bravo Clan**");
    expect(field(result, "Type not configured")).toContain("recruiting not configured");
    expect(field(result, "About this view")).toContain("types do not change placement ranking");
  });

  it("renders only the invoking guild's profiles for clans in this placement context", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan", "A"),
      makeTrackedClan("#BBB222", "Bravo Clan", "B"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      ...ladderMembers("#AAA111", 1),
      ...ladderMembers("#BBB222", 100),
    ]);
    prismaMock.clanRecruitmentProfile.findMany.mockImplementation(async (args: any) => {
      if (args.where.guildId !== "guild-1") return [];
      return [
        { clanTag: "#AAA111", blacklistType: "A", acceptingRecruits: true, familyFriendly: null, updatedByDiscordUserId: null, updatedAt: new Date() },
        { clanTag: "#BBB222", blacklistType: "B", acceptingRecruits: false, familyFriendly: null, updatedByDiscordUserId: null, updatedAt: new Date() },
        { clanTag: "#OUTSIDE", blacklistType: "C", acceptingRecruits: true, familyFriendly: null, updatedByDiscordUserId: null, updatedAt: new Date() },
      ];
    });

    const result = await new CompoPlaceService().readPlace(155000, "TH16", "guild-1");
    const secondGuild = await new CompoPlaceService().readPlace(155000, "TH16", "guild-2");
    const queries = prismaMock.clanRecruitmentProfile.findMany.mock.calls.map(([query]) => query as any);

    expect(queries).toEqual(["guild-1", "guild-2"].map((guildId) => ({
      where: { guildId, clanTag: { in: ["#AAA111", "#BBB222"] } },
      select: { clanTag: true, blacklistType: true, acceptingRecruits: true },
    })));
    expect(field(result, "Type A")).toContain("**A** · composition does not fit");
    expect(field(result, "Type A")).toContain("accepting recruits");
    expect(result.embeds.flatMap((embed) => embed.toJSON().fields ?? []).map(({ name }) => name))
      .toContain("Type A — Swap to war base and attack seriously");
    expect(field(result, "Type B")).toContain("not accepting recruits");
    expect(field(result, "Type C")).toContain("No clans configured for this type.");
    expect(JSON.stringify(result.embeds.map((embed) => embed.toJSON()))).not.toContain("OUTSIDE");
    expect(result.eligibleClanTags.sort()).toEqual(["#AAA111", "#BBB222"]);
    expect(field(secondGuild, "Type A")).toContain("No clans configured for this type.");
    expect(field(secondGuild, "Type not configured")).toContain("**A**");
    expect(field(secondGuild, "Type not configured")).toContain("**B**");
  });

  it("keeps all placement pages available when the guild profile read fails", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan", "A"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(ladderMembers("#AAA111", 1));
    prismaMock.clanRecruitmentProfile.findMany.mockRejectedValue(new Error(`${"x".repeat(600)}\ntrailing`));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await new CompoPlaceService().readPlace(155000, "TH16", "guild-1");

    expect(result.pageLabels).toEqual(["Recommended", "Composition", "Blacklist", "Inactivity + compo"]);
    expect(field(result, "Profile data unavailable")).toContain("both are unknown");
    expect(field(result, "Placement facts")).toContain("**A** · composition");
    expect(field(result, "Placement facts")).not.toContain("not configured");
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0]?.[0]).toMatch(/\[compo-place\] event=blacklist_profile_read_failed/);
    expect(String(warning.mock.calls[0]?.[0]).length).toBeLessThan(300);
    expect(String(warning.mock.calls[0]?.[0])).not.toMatch(/[\r\n]/);
  });

  it("lists a proven vacancy before tied eligible fillers with copyable tags", async () => {
    const reference = ladderReference();
    if (reference.status !== "ELIGIBLE") throw new Error("Fixture reference unavailable");
    vi.mocked(CompoOperationalReferenceService.prototype.load).mockResolvedValue({
      ...reference,
      population: {
        ...reference.population,
        bands: [{ weightMinInclusive: 1, weightMaxInclusive: 20_000_000, estimated: false, targets: { TH15: 12 } }],
      },
    });
    const open = ladderMembers("#AAA111", 1, LADDER.filter((weight) => weight !== 145000));
    const full = ladderMembers("#BBB222", 100, LADDER.map((weight) => weight === 144000 || weight === 143000 ? 145000 : weight));
    const equalFillers = full.filter((member) => member.weight === 145000);
    equalFillers[2]!.role = "coLeader";
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "North Keep"),
      makeTrackedClan("#BBB222", "Sunset Bridge"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([...open, ...full]);
    prismaMock.fillerAccount.findMany.mockResolvedValue(equalFillers.map((member) => ({ playerTag: member.playerTag })));
    vi.spyOn(WarPlanViolationHistoryService.prototype, "getClanPlayerViolationCounts").mockResolvedValue({
      period: "30d", cutoff: new Date(), clanTag: "#BBB222", hasCompletedEvaluations: true,
      evaluatedWarCount: 1, violationCountByPlayerTag: new Map(),
    });

    for (const command of [Compo, FindClan]) {
      const interaction = {
        commandName: command.name, guildId: "guild-1", user: { id: "staff-1" },
        deferReply: vi.fn().mockResolvedValue(undefined), editReply: vi.fn().mockResolvedValue(undefined),
        options: {
          getSubcommand: vi.fn().mockReturnValue("place"),
          getString: vi.fn().mockImplementation((name) => name === "weight" ? "145k" : null),
        },
      };
      await command.run({} as any, interaction as any, {} as any);
      expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      const [payload] = interaction.editReply.mock.calls.at(-1) ?? [];
      const lines: string[] = payload?.embeds[0]?.toJSON().fields?.find(({ name }: { name: string }) =>
        name.startsWith("Recommended"))?.value.split("\n").filter((line: string) => Boolean(line) && !line.startsWith("**Recommended**")) ?? [];
      const vacancy = lines.find((line) => line.includes("North Keep"));
      expect(vacancy).toContain("1 open");
      const swaps = lines.filter((line) => line.includes("same-band filler"));
      expect(swaps.every((line) => line.includes("Sunset Bridge"))).toBe(true);
      expect(swaps).toHaveLength(2);
      expect(lines.join("\n")).toContain("`" + equalFillers[0]!.playerTag + "`");
      expect(lines.join("\n")).toContain("`" + equalFillers[1]!.playerTag + "`");
      expect(lines.join("\n")).not.toContain(equalFillers[2]!.playerTag);
    }
    expect(InactiveWarService.prototype.listInactiveWarPlayers).toHaveBeenCalledWith({
      guildId: "guild-1", wars: 3, consecutive: true,
    });
  });

  it.each([Compo, FindClan])("$name ranks a confirmed opening without looking up hypothetical returners", async (command) => {
    prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan("#AAA111", "North Keep")]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(ladderMembers("#AAA111", 1, LADDER.slice(1)));
    prismaMock.clanHomeMembershipPeriod.findMany.mockRejectedValue(new Error("returner lookup unavailable"));
    const interaction = {
      commandName: command.name, guildId: "guild-1", user: { id: "staff-1" },
      deferReply: vi.fn().mockResolvedValue(undefined), editReply: vi.fn().mockResolvedValue(undefined),
      options: {
        getSubcommand: vi.fn().mockReturnValue("place"),
        getString: vi.fn().mockImplementation((name) => name === "weight" ? "175k" : null),
      },
    };
    await command.run({} as any, interaction as any, {} as any);
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    const [payload] = interaction.editReply.mock.calls.at(-1) ?? [];
    const fields = payload?.embeds?.[0]?.toJSON().fields;
    expect(fields).toEqual([expect.objectContaining({
      name: expect.stringMatching(/Recommended/), value: expect.stringMatching(/North Keep.*1 open/),
    })]);
    expect(prismaMock.clanHomeMembershipPeriod.findMany).not.toHaveBeenCalled();
    expect(JSON.stringify(payload?.embeds)).not.toMatch(/CWL|returners/i);
  });

  it("keeps public placement concise and reuses the loaded ACTUAL context and reference once", async () => {
    const replacementResolveSpy = vi.spyOn(
      CompoReplacementService.prototype,
      "resolveReplacementCandidates",
    );
    const violationCountSpy = vi.spyOn(
      WarPlanViolationHistoryService.prototype,
      "getClanPlayerViolationCounts",
    );
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan", "RR"),
      makeTrackedClan("#BBB222", "Bravo Clan", "RD"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      ...ladderMembers("#AAA111", 1),
      ...ladderMembers("#BBB222", 100),
    ]);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: validPlayerTag(2), discordUserId: "555555555555555555" },
      { playerTag: validPlayerTag(100), discordUserId: "666666666666666666" },
      { playerTag: validPlayerTag(101), discordUserId: "777777777777777777" },
    ]);
    prismaMock.playerActivity.findMany.mockResolvedValue([
      { tag: validPlayerTag(2), lastSeenAt: new Date("2026-04-01T00:00:00.000Z") },
      { tag: validPlayerTag(3), lastSeenAt: new Date("2026-04-01T00:00:00.000Z") },
      { tag: validPlayerTag(100), lastSeenAt: new Date("2026-05-14T00:00:00.000Z") },
      { tag: validPlayerTag(101), lastSeenAt: new Date("2026-05-14T00:00:00.000Z") },
    ]);
    prismaMock.fillerAccount.findMany.mockResolvedValue([
      { playerTag: validPlayerTag(1) },
      { playerTag: validPlayerTag(2) },
    ]);
    vi.spyOn(InactiveWarService.prototype, "listInactiveWarPlayers").mockResolvedValue({
      results: [
        {
          clanTag: "#AAA111",
          playerTag: "#P000002",
          playerName: "Alpha Two",
          townHall: 15,
          missedWars: 2,
          participationWars: 3,
          totalTrueStars: 0,
          avgAttackDelay: null,
          lateAttacks: 0,
          warsAvailable: 3,
          missedWarStates: [],
        },
        {
          clanTag: "#AAA111",
          playerTag: "#P000008",
          playerName: "Alpha Three",
          townHall: 15,
          missedWars: 2,
          participationWars: 3,
          totalTrueStars: 0,
          avgAttackDelay: null,
          lateAttacks: 0,
          warsAvailable: 3,
          missedWarStates: [],
        },
      ],
      trackedTags: ["#AAA111", "#BBB222"],
      trackedNameByTag: new Map([
        ["#AAA111", "Alpha Clan"],
        ["#BBB222", "Bravo Clan"],
      ]),
      trackedBadgeByTag: new Map([
        ["#AAA111", null],
        ["#BBB222", null],
      ]),
      warnings: [],
      diagnosticNote: null,
    });

    const result = await new CompoPlaceService().readPlace(145000, "TH15", "guild-1");

    expect(replacementResolveSpy).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: "guild-1", weight: 145000 }),
    );
    expect(replacementResolveSpy.mock.calls[0]?.[0]).not.toHaveProperty(
      "includeViolationCounts",
      true,
    );
    expect(violationCountSpy).not.toHaveBeenCalled();

    expect(prismaMock.trackedClan.findMany).toHaveBeenCalledTimes(1);
    expect(CompoOperationalReferenceService.prototype.load).toHaveBeenCalledTimes(1);
    const first = result.embeds[0]?.toJSON().fields ?? [];
    expect(first.length).toBe(1);
    expect(result.pageLabels).toEqual(["Recommended", "Composition", "Blacklist", "Inactivity + compo"]);
    expect(JSON.stringify(first)).not.toContain("Player ");
  });

  it("uses member weight, then deferred weight, then WAR effective weight", () => {
    const sources = { deferredWeight: 166000, sameClanWarWeight: 155000, anyWarWeight: 170000 };
    expect(resolveActualCompoWeight({ ...sources, memberWeight: 145000 })).toBe(145000);
    expect(resolveActualCompoWeight({ ...sources, memberWeight: 0 })).toBe(166000);
    expect(resolveActualCompoWeight({ ...sources, memberWeight: 0, deferredWeight: null })).toBe(155000);
    expect(
      resolveActualCompoWeight({ memberWeight: 0, deferredWeight: null, sameClanWarWeight: null, anyWarWeight: null }),
    ).toBeNull();
  });

  it("keeps the open slot but no recommendation for a clan with unresolved weights", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([makeTrackedClan("#AAA111", "Alpha Clan")]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      makeZeroWeightMember({ clanTag: "#AAA111", playerTag: "#P000002" }),
    ]);

    const result = await new CompoPlaceService().readPlace(145000, "TH15", "guild-1");

    expect(result.eligibleClanTags).toEqual([]);
    expect(JSON.stringify(result.embeds.map((embed) => embed.toJSON()))).toContain("a member has no confirmed weight");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("refreshes ACTUAL member weights and live member counts for all tracked clans before rereading persisted place data", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      makeTrackedClan("#AAA111", "Alpha Clan"),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      makeCurrentMembers({
        clanTag: "#AAA111",
        counts: { TH15: 50 },
      }),
    );
    const syncAllTrackedClansSpy = vi
      .spyOn(FwaClanMembersSyncService.prototype, "syncAllTrackedClans")
      .mockResolvedValue({
        clanCount: 1,
        rowCount: 50,
        changedRowCount: 50,
        failedClans: [],
      });
    const refreshCurrentClanMembersSpy = vi
      .spyOn(FwaClanMembersSyncService.prototype, "refreshCurrentClanMembersForClanTags")
      .mockResolvedValue({
        clanCount: 1,
        rowCount: 50,
        changedRowCount: 50,
        failedClans: [],
      });
    const getCompoLinkedSheetSpy = vi.spyOn(
      GoogleSheetsService.prototype,
      "getCompoLinkedSheet",
    );

    await new CompoPlaceService().refreshPlace(145000, "TH15", "guild-1");

    expect(syncAllTrackedClansSpy).toHaveBeenCalledWith({
      force: true,
    });
    expect(refreshCurrentClanMembersSpy).toHaveBeenCalledWith(["#AAA111"]);
    expect(getCompoLinkedSheetSpy).not.toHaveBeenCalled();
  });
});
