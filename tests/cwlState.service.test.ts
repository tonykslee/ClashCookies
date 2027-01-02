import { warStartupReconciliationGate } from "../src/services/WarStartupReconciliationGate";
import { Prisma, type CwlRoundMemberHistory } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const txMock = vi.hoisted(() => ({
  cwlEventInstance: {
    create: vi.fn(),
    update: vi.fn(),
    findUnique: vi.fn(),
  },
  cwlEventWarTag: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
  },
  cwlEventClan: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
    upsert: vi.fn(),
  },
  currentCwlRound: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
  },
  currentCwlPrepSnapshot: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
  },
  cwlRoundMemberCurrent: {
    deleteMany: vi.fn(),
    createMany: vi.fn(),
  },
  cwlRoundHistory: {
    upsert: vi.fn(),
  },
  cwlRoundMemberHistory: {
    findMany: vi.fn(),
    deleteMany: vi.fn(),
    createMany: vi.fn(),
  },
  cwlPlayerClanSeason: {
    count: vi.fn(),
    findMany: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
  },
  cwlSeasonRosterState: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
}));

const prismaMock = vi.hoisted(() => ({
  cwlEventClan: {
    findMany: vi.fn(),
  },
  cwlTrackedClan: {
    findMany: vi.fn(),
  },
  currentCwlRound: {
    findUnique: vi.fn(),
  },
  currentCwlPrepSnapshot: {
    findUnique: vi.fn(),
  },
  cwlRoundMemberCurrent: {
    findMany: vi.fn(),
  },
  cwlRoundHistory: {
    findUnique: vi.fn(),
  },
  cwlRoundMemberHistory: {
    findMany: vi.fn(),
  },
  cwlPlayerClanSeason: {
    count: vi.fn(),
    findMany: vi.fn(),
  },
  cwlSeasonRosterState: {
    findUnique: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
  },
  fwaClanMemberCurrent: { findMany: vi.fn() },
  fwaPlayerCatalog: { findMany: vi.fn() },
  externalPlayerWeightCurrent: { findMany: vi.fn() },
  weightInputDeferment: { findMany: vi.fn() },
  playerLink: {
    findMany: vi.fn(),
  },
  $transaction: vi.fn(async (fn: (tx: typeof txMock) => Promise<unknown>, _options?: unknown) => fn(txMock)),
}));

const CWL_TAG_ALPHABET = "PYLQGRJCUV0289";

function buildValidCwlTag(index: number): string {
  let value = Math.max(0, Math.trunc(index));
  const body: string[] = [];
  for (let position = 0; position < 4; position += 1) {
    body.unshift(CWL_TAG_ALPHABET[value % CWL_TAG_ALPHABET.length]);
    value = Math.floor(value / CWL_TAG_ALPHABET.length);
  }
  return `#${body.join("")}`;
}

function buildValidCwlRosterMembers(count: number, labelPrefix = "Player") {
  return Array.from({ length: count }, (_, index) => ({
    tag: buildValidCwlTag(index),
    name: `${labelPrefix} ${index + 1}`,
    townHallLevel: 16 - (index % 6),
  }));
}

/** Gives a war the size of its own lineup and an opponent lineup to match, as the game always does. */
function sized<T extends { teamSize?: number; clan: { members: unknown[] }; opponent: object }>(war: T) {
  const size = war.clan.members.length;
  return {
    ...war,
    teamSize: size,
    opponent: { ...war.opponent, members: Array.from({ length: size }, (_, index) => ({ tag: buildValidCwlTag(9001 + index) })) },
  };
}

function buildNeutralLeagueWar(clanTag: string, clanName = "CWL Alpha") {
  return sized({
    state: "notInWar",
    attacksPerMember: 1,
    clan: {
      tag: clanTag,
      name: clanName,
      members: [{ tag: "#PYLQ0289", name: "Alpha" }],
    },
    opponent: {
      tag: "#Q2V8P9L2",
      name: "Opponent One",
    },
  });
}

const DEFAULT_EVENT_INSTANCE_ID = "event-current";
const DEFAULT_WAR_TAG_1 = buildValidCwlTag(5001);
const DEFAULT_WAR_TAG_2 = buildValidCwlTag(5002);
const DEFAULT_EVENT_RECORD = {
  id: DEFAULT_EVENT_INSTANCE_ID,
  season: "2026-04",
  anchorWarTag: DEFAULT_WAR_TAG_1,
  firstObservedAt: new Date("2026-04-01T00:00:00.000Z"),
  lastObservedAt: new Date("2026-04-01T00:00:00.000Z"),
};

const HISTORY_CLAN_TAG = "#2QG2C08UP";

/** Supplies ended rounds through the normal public refresh entry point. */
function historyRefreshFixture(roundSizes: number[]) {
  const warTags = roundSizes.map((_, index) => buildValidCwlTag(5001 + index));
  const wars = new Map(warTags.map((warTag, index) => [warTag, sized({
    ...buildNeutralLeagueWar(HISTORY_CLAN_TAG),
    state: "warEnded",
    clan: {
      tag: HISTORY_CLAN_TAG,
      name: "CWL Alpha",
      members: buildValidCwlRosterMembers(roundSizes[index]).map((member, position) => ({
        tag: member.tag,
        name: member.name,
        townhallLevel: member.townHallLevel,
        mapPosition: position + 1,
        attacks: [{ stars: 2, destructionPercentage: 80 }],
      })),
    },
  })]));
  const cocService = {
    getClanWarLeagueGroup: vi.fn().mockResolvedValue({
      season: "2026-04",
      state: "warEnded",
      clans: [{ tag: HISTORY_CLAN_TAG, members: buildValidCwlRosterMembers(30) }],
      rounds: warTags.map((warTag) => ({ warTags: [warTag] })),
    }),
    getClanWarLeagueWar: vi.fn(async (warTag: string) => wars.get(warTag)),
  };
  return () => cwlStateService.refreshTrackedCwlStateForClan({
    cocService: cocService as unknown as Parameters<typeof cwlStateService.refreshTrackedCwlStateForClan>[0]["cocService"],
    clanTag: HISTORY_CLAN_TAG,
    season: "2026-04",
  });
}

/** Reads the staged member payloads for use as the persisted replay fixture. */
function writtenHistoryMembers(): Omit<CwlRoundMemberHistory, "createdAt" | "updatedAt">[] {
  return txMock.cwlRoundMemberHistory.createMany.mock.calls.flatMap(([{ data }]) => data);
}

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import {
  CwlTrackedStateRefreshPartialError,
  cwlStateService,
} from "../src/services/CwlStateService";

describe("CwlStateService", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    prismaMock.cwlEventClan.findMany.mockResolvedValue([
      {
        clanTag: "#2QG2C08UP",
        eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
        eventInstance: DEFAULT_EVENT_RECORD,
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findUnique.mockResolvedValue(null);
    prismaMock.currentCwlPrepSnapshot.findUnique.mockResolvedValue(null);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundHistory.findUnique.mockResolvedValue(null);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.count.mockResolvedValue(0);
    prismaMock.cwlSeasonRosterState.findUnique.mockResolvedValue(null);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockImplementation(async (fn: (tx: typeof txMock) => Promise<unknown>, _options?: unknown) => fn(txMock));

    txMock.cwlEventInstance.create.mockResolvedValue(DEFAULT_EVENT_RECORD);
    txMock.cwlEventInstance.update.mockResolvedValue(DEFAULT_EVENT_RECORD);
    txMock.cwlEventInstance.findUnique.mockResolvedValue(DEFAULT_EVENT_RECORD);
    txMock.cwlEventWarTag.findMany.mockResolvedValue([]);
    txMock.cwlEventWarTag.updateMany.mockResolvedValue({ count: 0 });
    txMock.cwlEventWarTag.create.mockResolvedValue(undefined);
    txMock.cwlEventClan.findMany.mockResolvedValue([]);
    txMock.cwlEventClan.updateMany.mockResolvedValue({ count: 0 });
    txMock.cwlEventClan.update.mockResolvedValue(undefined);
    txMock.cwlEventClan.create.mockResolvedValue(undefined);
    txMock.cwlEventClan.upsert.mockResolvedValue(undefined);
    txMock.currentCwlRound.upsert.mockResolvedValue(undefined);
    txMock.currentCwlRound.deleteMany.mockResolvedValue({ count: 0 });
    txMock.currentCwlPrepSnapshot.upsert.mockResolvedValue(undefined);
    txMock.currentCwlPrepSnapshot.update.mockResolvedValue(undefined);
    txMock.currentCwlPrepSnapshot.deleteMany.mockResolvedValue({ count: 0 });
    txMock.cwlRoundMemberCurrent.deleteMany.mockResolvedValue({ count: 0 });
    txMock.cwlRoundMemberCurrent.createMany.mockResolvedValue({ count: 0 });
    txMock.cwlRoundHistory.upsert.mockResolvedValue(undefined);
    txMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);
    txMock.cwlRoundMemberHistory.deleteMany.mockResolvedValue({ count: 0 });
    txMock.cwlRoundMemberHistory.createMany.mockResolvedValue({ count: 0 });
    txMock.cwlPlayerClanSeason.count.mockResolvedValue(0);
    txMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    txMock.cwlPlayerClanSeason.upsert.mockResolvedValue(undefined);
    txMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 0 });
    txMock.cwlSeasonRosterState.findUnique.mockResolvedValue(null);
    txMock.cwlSeasonRosterState.upsert.mockResolvedValue(undefined);
  });

  it("replays a seven-round, 30-player history with one read and zero writes", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: HISTORY_CLAN_TAG }]);
    const refresh = historyRefreshFixture([30, 30, 30, 30, 30, 30, 30]);
    await refresh();
    expect(txMock.cwlRoundMemberHistory.deleteMany).toHaveBeenCalledTimes(7);
    expect(txMock.cwlRoundMemberHistory.createMany).toHaveBeenCalledTimes(7);
    const stored = writtenHistoryMembers();
    expect(stored).toHaveLength(210);
    txMock.cwlRoundMemberHistory.findMany.mockResolvedValue(stored.reverse().map((row) => ({
      ...row,
      createdAt: new Date("2026-04-01T00:00:00Z"),
      updatedAt: new Date("2026-04-02T00:00:00Z"),
    })));
    vi.clearAllMocks();

    await refresh();

    expect(txMock.cwlRoundMemberHistory.deleteMany).not.toHaveBeenCalled();
    expect(txMock.cwlRoundMemberHistory.createMany).not.toHaveBeenCalled();
    expect(txMock.cwlRoundMemberHistory.findMany).toHaveBeenCalledTimes(1);
    expect(txMock.cwlRoundMemberHistory.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
        clanTag: HISTORY_CLAN_TAG,
        roundDay: { in: [1, 2, 3, 4, 5, 6, 7] },
      },
    }));
    expect(prismaMock.cwlRoundMemberHistory.findMany).not.toHaveBeenCalled();
  });

  it("returns exact season registration identities only when they match the authoritative roster count", async () => {
    prismaMock.cwlSeasonRosterState.findUnique.mockResolvedValue({
      season: "2026-04",
      authoritativeRosterCount: 2,
    } as any);
    prismaMock.currentCwlRound.findUnique.mockResolvedValue({ season: "2026-04", teamSize: 15 } as any);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([
      { playerTag: "#PYYY" },
      { playerTag: "#YYYY" },
    ] as any);

    await expect(cwlStateService.getSeasonRosterWeightContext({
      clanTag: HISTORY_CLAN_TAG,
      season: "2026-04",
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
    })).resolves.toEqual({ registeredPlayerTags: ["#PYYY", "#YYYY"], warSize: 15 });
    expect(prismaMock.cwlPlayerClanSeason.findMany).toHaveBeenCalledWith({
      where: { eventInstanceId: DEFAULT_EVENT_INSTANCE_ID, season: "2026-04", cwlClanTag: HISTORY_CLAN_TAG },
      select: { playerTag: true },
      orderBy: { playerTag: "asc" },
    });

    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([{ playerTag: "#PYYY" }] as any);
    await expect(cwlStateService.getSeasonRosterWeightContext({
      clanTag: HISTORY_CLAN_TAG,
      season: "2026-04",
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
    })).resolves.toEqual({ registeredPlayerTags: null, warSize: 15 });
  });

  it.each([
    ["season", "2025-04"], ["playerName", "Old name"], ["mapPosition", null],
    ["townHall", null], ["attacksUsed", 0], ["attacksAvailable", 2],
    ["stars", 1], ["destruction", 79.5], ["subbedIn", false], ["subbedOut", true],
  ])("replaces a round after a same-count correction to %s", async (field, previousValue) => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: HISTORY_CLAN_TAG }]);
    const refresh = historyRefreshFixture([1]);
    await refresh();
    const [observed] = writtenHistoryMembers();
    txMock.cwlRoundMemberHistory.findMany.mockResolvedValue([{ ...observed, [field]: previousValue }]);
    vi.clearAllMocks();

    await refresh();

    expect(txMock.cwlRoundMemberHistory.deleteMany).toHaveBeenCalledTimes(1);
    expect(txMock.cwlRoundMemberHistory.createMany).toHaveBeenCalledTimes(1);
    expect(txMock.cwlRoundMemberHistory.createMany).toHaveBeenCalledWith({ data: [observed] });
  });

  it("fills missing members, removes extras and keeps a stored round whose lineup came back empty", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: HISTORY_CLAN_TAG }]);
    const refresh = historyRefreshFixture([2, 1, 0, 0]);
    await refresh();
    const [first, second, third] = writtenHistoryMembers();
    txMock.cwlRoundMemberHistory.findMany.mockResolvedValue([
      first,
      third,
      { ...third, playerTag: buildValidCwlTag(19) },
      { ...third, roundDay: 3 },
    ]);
    txMock.cwlRoundMemberHistory.deleteMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 2 })
      .mockResolvedValueOnce({ count: 1 });
    txMock.cwlRoundMemberHistory.createMany
      .mockResolvedValueOnce({ count: 2 })
      .mockResolvedValueOnce({ count: 1 });
    vi.clearAllMocks();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      await refresh();
      expect(txMock.cwlRoundMemberHistory.deleteMany.mock.calls).toEqual([1, 2].map((roundDay) => [{
        where: { eventInstanceId: DEFAULT_EVENT_INSTANCE_ID, clanTag: HISTORY_CLAN_TAG, roundDay },
      }]));
      expect(txMock.cwlRoundMemberHistory.createMany.mock.calls).toEqual([
        [{ data: [first, second] }],
        [{ data: [third] }],
      ]);
      const logs = info.mock.calls.map(([message]) => String(message));
      const phaseLogs = logs.filter((message) => message.includes("phase=history_members"));
      expect(phaseLogs).toHaveLength(3);
      expect(phaseLogs[2]).toMatch(/status=complete.*duration_ms=\d+.*compared_round_count=2 unchanged_round_count=0 replaced_round_count=2 deleted_row_count=3 inserted_row_count=3/);
    } finally {
      info.mockRestore();
    }
  });

  it.each([true, false])("reports only committed effects after a history-member commit error (retry=%s)", async (retry) => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: HISTORY_CLAN_TAG }]);
    const refresh = historyRefreshFixture([1]);
    await refresh();
    const stored = writtenHistoryMembers();
    txMock.cwlRoundMemberHistory.findMany.mockResolvedValueOnce([]);
    if (retry) txMock.cwlRoundMemberHistory.findMany.mockResolvedValueOnce(stored);
    txMock.cwlRoundMemberHistory.createMany.mockResolvedValueOnce({ count: 1 });
    vi.clearAllMocks();
    let failedAttempt = false;
    prismaMock.$transaction.mockImplementation(async (work, options) => {
      const readsBefore = txMock.cwlRoundMemberHistory.findMany.mock.calls.length;
      const result = await work(txMock);
      if (txMock.cwlRoundMemberHistory.findMany.mock.calls.length > readsBefore) {
        expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        if (!failedAttempt) {
          failedAttempt = true;
          throw Object.assign(new Error("commit failed"), { code: retry ? "P2034" : "P2028" });
        }
      }
      return result;
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      if (retry) {
        await refresh();
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/phase=history_members status=retry.*last_block=history_members_1.*attempts=1.*commit failed/));
      } else {
        await expect(refresh()).rejects.toBeInstanceOf(CwlTrackedStateRefreshPartialError);
        expect(error).toHaveBeenCalledWith(expect.stringMatching(/phase=history_members status=failed.*last_block=history_members_1.*attempts=1.*commit failed/));
      }
      const committed = info.mock.calls.map(([message]) => String(message))
        .filter((message) => message.includes("phase=history_members status=complete"));
      expect(committed).toHaveLength(retry ? 1 : 0);
      if (retry) {
        expect(committed[0]).toContain("attempts=2 compared_round_count=1 unchanged_round_count=1 replaced_round_count=0 deleted_row_count=0 inserted_row_count=0");
      }
      expect(txMock.cwlRoundMemberHistory.findMany).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(txMock.cwlRoundMemberHistory.createMany).toHaveBeenCalledTimes(1);
      for (const [message] of [...warn.mock.calls, ...error.mock.calls]) {
        expect(String(message)).not.toContain("unchanged_round_count=");
      }
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("persists a current preparation round and current-member summaries for tracked clans", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP" },
    ]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: [
              { tag: "#PYLQ0289", name: "Alpha", townHallLevel: 16 },
              { tag: "#QGRJ2222", name: "Bravo", townHallLevel: 15 },
            ],
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(sized({
        state: "preparation",
        preparationStartTime: "20260402T120000.000Z",
        startTime: "20260403T120000.000Z",
        endTime: "20260404T120000.000Z",
        attacksPerMember: 1,
        clan: {
          tag: "#2QG2C08UP",
          name: "CWL Alpha",
          members: [
            { tag: "#PYLQ0289", name: "Alpha", mapPosition: 1, townhallLevel: 16, attacks: [] },
            { tag: "#QGRJ2222", name: "Bravo", mapPosition: 2, townhallLevel: 15, attacks: [] },
          ],
        },
        opponent: {
          tag: "#Q2V8P9L2",
          name: "Opponent One",
          members: [],
        },
      })),
    };

    const result = await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(result).toMatchObject({
      season: "2026-04",
      trackedClanCount: 1,
      refreshedClanCount: 1,
      currentRoundCount: 1,
      currentMemberCount: 2,
      historyRoundCount: 0,
      historyMemberCount: 0,
    });
    expect(txMock.currentCwlRound.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          season: "2026-04",
          clanTag: "#2QG2C08UP",
          roundDay: 1,
          clanName: "CWL Alpha",
          opponentTag: "#Q2V8P9L2",
          opponentName: "Opponent One",
          roundState: "preparation",
        }),
      }),
    );
    expect(txMock.cwlRoundMemberCurrent.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            season: "2026-04",
            clanTag: "#2QG2C08UP",
            playerTag: "#PYLQ0289",
            roundDay: 1,
            playerName: "Alpha",
            attacksAvailable: 0,
          }),
        ]),
      }),
    );
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          season: "2026-04",
          playerTag: "#PYLQ0289",
          cwlClanTag: "#2QG2C08UP",
          daysParticipated: 1,
          lastRoundDay: 1,
        }),
      }),
    );
    expect(txMock.currentCwlPrepSnapshot.deleteMany).toHaveBeenCalledWith({
      where: {
        eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
        clanTag: "#2QG2C08UP",
      },
    });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(6);
  });

  it("reconciles the first trusted authoritative CWL season roster even when legacy persisted rows were inflated", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    txMock.cwlSeasonRosterState.findUnique.mockResolvedValue(null);
    txMock.cwlPlayerClanSeason.count.mockResolvedValue(30);
    txMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 15 });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: [
              { tag: "#PYLQ0289", name: "Alpha", townHallLevel: 16 },
              { tag: "#QGRJ2222", name: "Bravo", townHallLevel: 15 },
              { tag: "#CUV9082", name: "Charlie", townHallLevel: 15 },
              { tag: "#LQ9P8R2", name: "Delta", townHallLevel: 14 },
              { tag: "#RJCUV08", name: "Echo", townHallLevel: 13 },
              { tag: "#GRJCU08", name: "Foxtrot", townHallLevel: 13 },
              { tag: "#QCUV289", name: "Golf", townHallLevel: 12 },
              { tag: "#PYLQ289", name: "Hotel", townHallLevel: 12 },
              { tag: "#V0289PY", name: "India", townHallLevel: 11 },
              { tag: "#U0289PY", name: "Juliet", townHallLevel: 11 },
              { tag: "#CUV0289", name: "Kilo", townHallLevel: 10 },
              { tag: "#GRJ0289", name: "Lima", townHallLevel: 10 },
              { tag: "#QGR0289", name: "Mike", townHallLevel: 9 },
              { tag: "#LQG0289", name: "November", townHallLevel: 9 },
              { tag: "#JCUV289", name: "Oscar", townHallLevel: 8 },
            ],
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    const result = await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(result).toMatchObject({
      season: "2026-04",
      trackedClanCount: 1,
      refreshedClanCount: 1,
    });
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledTimes(15);
    expect(txMock.cwlPlayerClanSeason.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
          cwlClanTag: "#2QG2C08UP",
          playerTag: {
            notIn: [
              "#PYLQ0289",
              "#QGRJ2222",
              "#CUV9082",
              "#LQ9P8R2",
              "#RJCUV08",
              "#GRJCU08",
              "#QCUV289",
              "#PYLQ289",
              "#V0289PY",
              "#U0289PY",
              "#CUV0289",
              "#GRJ0289",
              "#QGR0289",
              "#LQG0289",
              "#JCUV289",
            ],
          },
        },
      }),
    );
    expect(txMock.cwlSeasonRosterState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          season: "2026-04",
          clanTag: "#2QG2C08UP",
          authoritativeRosterCount: 15,
        }),
        update: expect.objectContaining({
          authoritativeRosterCount: 15,
        }),
      }),
    );
    expect(prismaMock.currentCwlPrepSnapshot.findUnique).not.toHaveBeenCalled();
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes(
          "event=tracked_cwl_season_roster_reconcile season=2026-04 clan_tag=#2QG2C08UP raw_observed_count=15 distinct_roster_count=15 previous_persisted_count=30 previous_authoritative_count=none stale_rows_removed=15 allowed=yes",
        ),
      ),
    ).toBe(true);
    infoSpy.mockRestore();
  });

  it("skips destructive season roster pruning when a later non-empty snapshot shrinks below the last authoritative count", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    txMock.cwlSeasonRosterState.findUnique.mockResolvedValue({
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      authoritativeRosterCount: 30,
      reconciledAt: new Date("2026-04-01T00:00:00.000Z"),
    } as any);
    txMock.cwlPlayerClanSeason.count.mockResolvedValue(30);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: [
              { tag: "#PYLQ0289", name: "Alpha", townHallLevel: 16 },
              { tag: "#QGRJ2222", name: "Bravo", townHallLevel: 15 },
              { tag: "#CUV9082", name: "Charlie", townHallLevel: 15 },
              { tag: "#LQ9P8R2", name: "Delta", townHallLevel: 14 },
              { tag: "#RJCUV08", name: "Echo", townHallLevel: 13 },
              { tag: "#GRJCU08", name: "Foxtrot", townHallLevel: 13 },
              { tag: "#QCUV289", name: "Golf", townHallLevel: 12 },
              { tag: "#PYLQ289", name: "Hotel", townHallLevel: 12 },
              { tag: "#V0289PY", name: "India", townHallLevel: 11 },
              { tag: "#U0289PY", name: "Juliet", townHallLevel: 11 },
              { tag: "#CUV0289", name: "Kilo", townHallLevel: 10 },
              { tag: "#GRJ0289", name: "Lima", townHallLevel: 10 },
              { tag: "#QGR0289", name: "Mike", townHallLevel: 9 },
              { tag: "#LQG0289", name: "November", townHallLevel: 9 },
              { tag: "#JCUV289", name: "Oscar", townHallLevel: 8 },
            ],
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    const result = await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(result).toMatchObject({
      season: "2026-04",
      trackedClanCount: 1,
      refreshedClanCount: 1,
    });
    expect(txMock.cwlPlayerClanSeason.upsert).not.toHaveBeenCalled();
    expect(txMock.cwlPlayerClanSeason.deleteMany).not.toHaveBeenCalled();
    expect(txMock.cwlSeasonRosterState.upsert).not.toHaveBeenCalled();
    expect(txMock.currentCwlPrepSnapshot.update).not.toHaveBeenCalled();
    expect(prismaMock.currentCwlPrepSnapshot.findUnique).not.toHaveBeenCalled();
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes(
          "event=tracked_cwl_season_roster_reconcile season=2026-04 clan_tag=#2QG2C08UP raw_observed_count=15 distinct_roster_count=15 previous_persisted_count=30 previous_authoritative_count=30 stale_rows_removed=0 allowed=no reason=suspicious_roster_shrink",
        ),
      ),
    ).toBe(true);
    infoSpy.mockRestore();
  });

  it.each([
    ["equal", 15],
    ["expanded", 10],
  ] as const)("allows %s authoritative counts to refresh when the candidate is not smaller", async (_label, previousAuthoritativeRosterCount) => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    txMock.cwlSeasonRosterState.findUnique.mockResolvedValue({
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      authoritativeRosterCount: previousAuthoritativeRosterCount,
      reconciledAt: new Date("2026-04-01T00:00:00.000Z"),
    } as any);
    txMock.cwlPlayerClanSeason.count.mockResolvedValue(18);
    txMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 3 });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: [
              { tag: "#PYLQ0289", name: "Alpha", townHallLevel: 16 },
              { tag: "#QGRJ2222", name: "Bravo", townHallLevel: 15 },
              { tag: "#CUV9082", name: "Charlie", townHallLevel: 15 },
              { tag: "#LQ9P8R2", name: "Delta", townHallLevel: 14 },
              { tag: "#RJCUV08", name: "Echo", townHallLevel: 13 },
              { tag: "#GRJCU08", name: "Foxtrot", townHallLevel: 13 },
              { tag: "#QCUV289", name: "Golf", townHallLevel: 12 },
              { tag: "#PYLQ289", name: "Hotel", townHallLevel: 12 },
              { tag: "#V0289PY", name: "India", townHallLevel: 11 },
              { tag: "#U0289PY", name: "Juliet", townHallLevel: 11 },
              { tag: "#CUV0289", name: "Kilo", townHallLevel: 10 },
              { tag: "#GRJ0289", name: "Lima", townHallLevel: 10 },
              { tag: "#QGR0289", name: "Mike", townHallLevel: 9 },
              { tag: "#LQG0289", name: "November", townHallLevel: 9 },
              { tag: "#JCUV289", name: "Oscar", townHallLevel: 8 },
            ],
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    const result = await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(result).toMatchObject({
      season: "2026-04",
      trackedClanCount: 1,
      refreshedClanCount: 1,
    });
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledTimes(15);
    expect(txMock.cwlPlayerClanSeason.deleteMany).toHaveBeenCalled();
    expect(txMock.cwlSeasonRosterState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          authoritativeRosterCount: 15,
        }),
        update: expect.objectContaining({
          authoritativeRosterCount: 15,
        }),
      }),
    );
    expect(prismaMock.currentCwlPrepSnapshot.findUnique).not.toHaveBeenCalled();
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes(
          `event=tracked_cwl_season_roster_reconcile season=2026-04 clan_tag=#2QG2C08UP raw_observed_count=15 distinct_roster_count=15 previous_persisted_count=18 previous_authoritative_count=${previousAuthoritativeRosterCount} stale_rows_removed=3 allowed=yes`,
        ),
      ),
    ).toBe(true);
    infoSpy.mockRestore();
  });

  it("skips season roster reconciliation when the fetched league roster is missing or empty and preserves the prior roster", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    txMock.cwlPlayerClanSeason.count.mockResolvedValue(4);
    txMock.cwlSeasonRosterState.findUnique.mockResolvedValue(null);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: [],
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    const result = await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(result).toMatchObject({
      season: "2026-04",
      trackedClanCount: 1,
      refreshedClanCount: 1,
    });
    expect(txMock.cwlPlayerClanSeason.upsert).not.toHaveBeenCalled();
    expect(txMock.cwlPlayerClanSeason.deleteMany).not.toHaveBeenCalled();
    expect(txMock.cwlSeasonRosterState.upsert).not.toHaveBeenCalled();
    expect(prismaMock.currentCwlPrepSnapshot.findUnique).not.toHaveBeenCalled();
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes(
          "event=tracked_cwl_season_roster_reconcile season=2026-04 clan_tag=#2QG2C08UP raw_observed_count=0 distinct_roster_count=0 previous_persisted_count=4 previous_authoritative_count=none stale_rows_removed=0 allowed=no reason=empty_members",
        ),
      ),
    ).toBe(true);
    infoSpy.mockRestore();
  });

  it("retries a serializable season roster conflict and rejects a later 15-player shrink after observing an authoritative count of 30", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    let serializableAttempts = 0;
    prismaMock.$transaction.mockImplementation(async (fn: (tx: typeof txMock) => Promise<unknown>, options?: unknown) => {
      if (options && (options as any).isolationLevel === Prisma.TransactionIsolationLevel.Serializable) {
        serializableAttempts += 1;
        const result = await fn(txMock);
        if (serializableAttempts === 1) {
          throw { code: "P2034" };
        }
        return result;
      }
      return fn(txMock);
    });
    txMock.cwlPlayerClanSeason.count.mockResolvedValueOnce(0).mockResolvedValueOnce(30);
    txMock.cwlSeasonRosterState.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        authoritativeRosterCount: 30,
        reconciledAt: new Date("2026-04-01T00:00:00.000Z"),
      } as any);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: buildValidCwlRosterMembers(15, "Alpha"),
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(
      prismaMock.$transaction.mock.calls.filter(([, options]) =>
        Boolean(options && (options as any).isolationLevel === Prisma.TransactionIsolationLevel.Serializable),
      ),
    ).toHaveLength(2);
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledTimes(15);
    expect(txMock.cwlPlayerClanSeason.deleteMany).toHaveBeenCalledTimes(1);
    expect(txMock.cwlSeasonRosterState.upsert).toHaveBeenCalledTimes(1);
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes(
          "event=tracked_cwl_season_roster_reconcile season=2026-04 clan_tag=#2QG2C08UP raw_observed_count=15 distinct_roster_count=15 previous_persisted_count=30 previous_authoritative_count=30 stale_rows_removed=0 allowed=no reason=suspicious_roster_shrink",
        ),
      ),
    ).toBe(true);
    infoSpy.mockRestore();
  });

  it("retries a conflicting 32-player season roster after a 35-player accept and then rejects the shrink", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    let serializableAttempts = 0;
    prismaMock.$transaction.mockImplementation(async (fn: (tx: typeof txMock) => Promise<unknown>, options?: unknown) => {
      if (options && (options as any).isolationLevel === Prisma.TransactionIsolationLevel.Serializable) {
        serializableAttempts += 1;
        const result = await fn(txMock);
        if (serializableAttempts === 1) {
          throw { code: "P2034" };
        }
        return result;
      }
      return fn(txMock);
    });
    txMock.cwlPlayerClanSeason.count.mockResolvedValueOnce(30).mockResolvedValueOnce(35);
    txMock.cwlSeasonRosterState.findUnique
      .mockResolvedValueOnce({
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        authoritativeRosterCount: 30,
        reconciledAt: new Date("2026-04-01T00:00:00.000Z"),
      } as any)
      .mockResolvedValueOnce({
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        authoritativeRosterCount: 35,
        reconciledAt: new Date("2026-04-02T00:00:00.000Z"),
      } as any);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: buildValidCwlRosterMembers(32, "Bravo"),
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(
      prismaMock.$transaction.mock.calls.filter(([, options]) =>
        Boolean(options && (options as any).isolationLevel === Prisma.TransactionIsolationLevel.Serializable),
      ),
    ).toHaveLength(2);
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledTimes(32);
    expect(txMock.cwlPlayerClanSeason.deleteMany).toHaveBeenCalledTimes(1);
    expect(txMock.cwlSeasonRosterState.upsert).toHaveBeenCalledTimes(1);
    expect(
      infoSpy.mock.calls.some(([message]) =>
        String(message).includes(
          "event=tracked_cwl_season_roster_reconcile season=2026-04 clan_tag=#2QG2C08UP raw_observed_count=32 distinct_roster_count=32 previous_persisted_count=35 previous_authoritative_count=35 stale_rows_removed=0 allowed=no reason=suspicious_roster_shrink",
        ),
      ),
    ).toBe(true);
    infoSpy.mockRestore();
  });

  it("writes the accepted season roster rows, stale-row pruning, and authoritative state exactly once after a successful attempt", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    txMock.cwlPlayerClanSeason.count.mockResolvedValue(18);
    txMock.cwlSeasonRosterState.findUnique.mockResolvedValue(null);
    txMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 3 });
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: buildValidCwlRosterMembers(15, "Gamma"),
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledTimes(15);
    expect(txMock.cwlPlayerClanSeason.deleteMany).toHaveBeenCalledTimes(1);
    expect(txMock.cwlSeasonRosterState.upsert).toHaveBeenCalledTimes(1);
    expect(txMock.currentCwlPrepSnapshot.upsert).not.toHaveBeenCalled();
    expect(
      prismaMock.$transaction.mock.calls.filter(([, options]) =>
        Boolean(options && (options as any).isolationLevel === Prisma.TransactionIsolationLevel.Serializable),
      ),
    ).toHaveLength(1);
  });

  it("isolates a clan after serializable season-roster retries are exhausted", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.$transaction.mockImplementation(async (_fn: (tx: typeof txMock) => Promise<unknown>, options?: unknown) => {
      if (options && (options as any).isolationLevel === Prisma.TransactionIsolationLevel.Serializable) {
        throw { code: "P2034" };
      }
      return _fn(txMock);
    });
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: buildValidCwlRosterMembers(15, "Delta"),
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    await expect(
      cwlStateService.refreshTrackedCwlState({
        cocService: cocService as any,
        season: "2026-04",
      }),
    ).rejects.toMatchObject({
      name: CwlTrackedStateRefreshPartialError.name,
      result: {
        refreshedClanCount: 0,
        failedClanCount: 1,
        failedClanTagSample: ["#2QG2C08UP"],
      },
    });
    expect(
      prismaMock.$transaction.mock.calls.filter(([, options]) =>
        Boolean(options && (options as any).isolationLevel === Prisma.TransactionIsolationLevel.Serializable),
      ),
    ).toHaveLength(3);
  });

  it("isolates a non-retryable season-roster failure after one attempt", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.$transaction.mockImplementation(async (_fn: (tx: typeof txMock) => Promise<unknown>, options?: unknown) => {
      if (options && (options as any).isolationLevel === Prisma.TransactionIsolationLevel.Serializable) {
        throw new Error("boom");
      }
      return _fn(txMock);
    });
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: buildValidCwlRosterMembers(15, "Echo"),
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    await expect(
      cwlStateService.refreshTrackedCwlStateForClan({
        cocService: cocService as any,
        clanTag: "#2QG2C08UP",
        season: "2026-04",
      }),
    ).rejects.toMatchObject({
      name: CwlTrackedStateRefreshPartialError.name,
      result: {
        trackedClanCount: 1,
        refreshedClanCount: 0,
        failedClanCount: 1,
        failedClanTagSample: ["#2QG2C08UP"],
      },
    });
    expect(
      prismaMock.$transaction.mock.calls.filter(([, options]) =>
        Boolean(options && (options as any).isolationLevel === Prisma.TransactionIsolationLevel.Serializable),
      ),
    ).toHaveLength(1);
  });

  it("continues persisting later tracked clans after one history-member replacement fails", async () => {
    const firstClanTag = "#2QG2C08UP";
    const secondClanTag = "#2CCUGYG8V";
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: firstClanTag },
      { tag: secondClanTag },
    ]);
    txMock.cwlRoundMemberHistory.createMany.mockRejectedValueOnce(new Error("history replacement failed"));
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockImplementation(async (clanTag: string) => ({
        season: "2026-04",
        state: "warEnded",
        clans: [{ tag: clanTag, members: [{ tag: "#PYLQ0289", name: "Alpha", townHallLevel: 16 }] }],
        rounds: [{ warTags: [clanTag === firstClanTag ? DEFAULT_WAR_TAG_1 : DEFAULT_WAR_TAG_2] }],
      })),
      getClanWarLeagueWar: vi.fn().mockImplementation(async (warTag: string) => (sized({
        state: "warEnded",
        attacksPerMember: 1,
        clan: {
          tag: warTag === DEFAULT_WAR_TAG_1 ? firstClanTag : secondClanTag,
          name: "CWL Alpha",
          members: [{ tag: "#PYLQ0289", name: "Alpha", mapPosition: 1, townhallLevel: 16, attacks: [] }],
        },
        opponent: { tag: "#Q2V8P9L2", name: "Opponent One", members: [] },
      }))),
    };

    await expect(
      cwlStateService.refreshTrackedCwlState({
        cocService: cocService as any,
        season: "2026-04",
      }),
    ).rejects.toMatchObject({
      name: CwlTrackedStateRefreshPartialError.name,
      result: {
        trackedClanCount: 2,
        refreshedClanCount: 1,
        failedClanCount: 1,
        failedClanTagSample: [firstClanTag],
        currentRoundCount: 0,
        historyRoundCount: 1,
        historyMemberCount: 1,
      },
    });
    expect(txMock.cwlRoundMemberHistory.createMany).toHaveBeenCalledTimes(2);
  });

  it("does not let season roster reconciliation own currentCwlPrepSnapshot writes", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    txMock.cwlPlayerClanSeason.count.mockResolvedValue(0);
    txMock.cwlSeasonRosterState.findUnique.mockResolvedValue(null);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: buildValidCwlRosterMembers(15, "Foxtrot"),
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP")),
    };

    await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(txMock.currentCwlPrepSnapshot.upsert).not.toHaveBeenCalled();
  });

  it("does not count a refresh with a failed round fetch as startup reconciliation", async () => {
    const getClanWarLeagueWar = vi.fn().mockRejectedValue(new Error("api down"));
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [{ tag: "#2QG2C08UP", members: [{ tag: "#PYLQ0289", name: "Alpha" }] }],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar,
    };
    const refresh = () =>
      cwlStateService.refreshTrackedCwlStateForClan({
        cocService: cocService as any,
        clanTag: "#2QG2C08UP",
        season: "2026-04",
      });
    warStartupReconciliationGate.arm();

    try {
      // The clan state is still persisted, but with a round missing.
      await expect(refresh()).resolves.toMatchObject({
        refreshedClanCount: 1,
        fetchFailures: [{ clanTag: "#2QG2C08UP", error: new Error("api down") }],
      });
      expect(warStartupReconciliationGate.isCwlReconciled("#2QG2C08UP")).toBe(false);

      getClanWarLeagueWar.mockResolvedValue(buildNeutralLeagueWar("#2QG2C08UP"));
      expect(await refresh()).not.toHaveProperty("fetchFailures");
      expect(warStartupReconciliationGate.isCwlReconciled("#2QG2C08UP")).toBe(true);
    } finally {
      warStartupReconciliationGate.reset();
    }
  });

  it("reports a failed league group read, but not a clan without a group", async () => {
    const refresh = (getClanWarLeagueGroup: () => Promise<unknown>) =>
      cwlStateService.refreshTrackedCwlStateForClan({
        cocService: { getClanWarLeagueGroup, getClanWarLeagueWar: vi.fn() } as any,
        clanTag: "#2QG2C08UP",
        season: "2026-04",
      });
    const error = new Error("api down");

    expect(await refresh(async () => { throw error; })).toMatchObject({
      refreshedClanCount: 0, fetchFailures: [{ clanTag: "#2QG2C08UP", error }],
    });
    expect(await refresh(async () => null)).not.toHaveProperty("fetchFailures");
  });

  it.each([
    ["missing", null, true],
    ["without clans", { state: "inWar" }, true],
    ["without a lineup", { ...buildNeutralLeagueWar("#2QG2C08UP"), clan: { tag: "#2QG2C08UP" } }, true],
    ["missing an attack's result", sized({
      ...buildNeutralLeagueWar("#2QG2C08UP"), state: "warEnded",
      clan: { tag: "#2QG2C08UP", members: [{ tag: "#PYLQ0289", attacks: [{ destructionPercentage: 50 }] }] },
    }), true],
    ["without a state", { ...buildNeutralLeagueWar("#2QG2C08UP"), state: undefined }, true],
    // A group with an odd number of clans leaves one without an opponent.
    ["between two other clans", buildNeutralLeagueWar("#QGRJ2222"), false],
  ])("treats an announced round whose war is %s as a gap: %#", async (_, war, gap) => {
    const result = await cwlStateService.refreshTrackedCwlStateForClan({
      cocService: {
        getClanWarLeagueGroup: async () => ({
          season: "2026-04", state: "inWar",
          clans: [{ tag: "#2QG2C08UP", members: [{ tag: "#PYLQ0289", name: "Alpha" }] }],
          rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }, { warTags: ["#0"] }],
        }),
        getClanWarLeagueWar: async () => war,
      } as any,
      clanTag: "#2QG2C08UP",
      season: "2026-04",
    });
    expect(Boolean(result.fetchFailures)).toBe(gap);
  });

  it.each(["preparation", "inWar", "warEnded"].flatMap((state) => [15, 30].map((size) => [state, size] as const)))(
    "accepts a complete %s lineup of %i, and no other count",
    async (state, size) => {
      const lineup = (count: number) =>
        buildValidCwlRosterMembers(count).map(({ tag, name }, index) => ({ tag, name, mapPosition: index + 1 }));
      const gap = async (members: unknown, opponents: unknown = lineup(size), teamSize: unknown = size) => {
        const result = await cwlStateService.refreshTrackedCwlStateForClan({
          cocService: {
            getClanWarLeagueGroup: async () => ({ season: "2026-04", state: "inWar", clans: [], rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }] }),
            getClanWarLeagueWar: async () => ({
              ...buildNeutralLeagueWar("#2QG2C08UP"), state, teamSize,
              clan: { tag: "#2QG2C08UP", members }, opponent: { tag: "#Q2V8P9L2", members: opponents },
            }),
          } as any,
          clanTag: "#2QG2C08UP",
          season: "2026-04",
        });
        return Boolean(result.fetchFailures);
      };
      const full = lineup(size);
      expect(await gap(full)).toBe(false);
      expect(await Promise.all([
        gap(lineup(size - 1)),
        gap(lineup(size + 1)),
        gap([]),
        gap([...full.slice(1), full[1]]),
        gap([...full, full[0]]),
        gap([...full.slice(1), { name: "No tag" }]),
        gap(full, lineup(size - 1)),
        gap(full, full, null),
      ])).toEqual(Array(8).fill(true));
    },
  );

  it.each([["inWar", 1], ["ended", 1], ["notInWar", undefined]])("handles a %s league group that lists no rounds", async (state, gaps) => {
    const result = await cwlStateService.refreshTrackedCwlStateForClan({
      cocService: { getClanWarLeagueGroup: async () => ({ season: "2026-04", state }), getClanWarLeagueWar: vi.fn() } as any,
      clanTag: "#2QG2C08UP",
      season: "2026-04",
    });
    expect(result.fetchFailures?.length).toBe(gaps);
  });

  it.each([
    ["keeps a stored round it could not read while it runs", 1, 60_000, 0],
    ["keeps a stored round it could not read after its end", 1, -60_000, 0],
    ["clears a stored round the league no longer lists", 2, -60_000, 1],
  ])("%s", async (_, roundDay, endsInMs, deletes) => {
    txMock.currentCwlRound.findUnique.mockResolvedValue({ roundDay, endTime: new Date(Date.now() + endsInMs) });
    await cwlStateService.refreshTrackedCwlStateForClan({
      cocService: {
        getClanWarLeagueGroup: async () => ({ season: "2026-04", state: "inWar", clans: [], rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }] }),
        getClanWarLeagueWar: async () => null,
      } as any,
      clanTag: "#2QG2C08UP",
      season: "2026-04",
    });
    expect(txMock.currentCwlRound.deleteMany).toHaveBeenCalledTimes(deletes);
    expect(txMock.cwlRoundMemberCurrent.deleteMany).toHaveBeenCalledTimes(deletes);
  });

  it("does not report another clan's unreadable war in a round whose own war was found", async () => {
    const result = await cwlStateService.refreshTrackedCwlStateForClan({
      cocService: {
        getClanWarLeagueGroup: async () => ({
          season: "2026-04", state: "preparation",
          clans: [{ tag: "#2QG2C08UP", members: [{ tag: "#PYLQ0289", name: "Alpha" }] }],
          rounds: [{ warTags: [DEFAULT_WAR_TAG_1, DEFAULT_WAR_TAG_2] }],
        }),
        getClanWarLeagueWar: async (warTag: string) => {
          if (warTag === DEFAULT_WAR_TAG_1) throw new Error("api down");
          return buildNeutralLeagueWar("#2QG2C08UP");
        },
      } as any,
      clanTag: "#2QG2C08UP",
      season: "2026-04",
    });
    expect(result).toMatchObject({ refreshedClanCount: 1 });
    expect(result).not.toHaveProperty("fetchFailures");
  });

  it("refreshes one clan only when asked for a targeted CWL clan refresh", async () => {
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: [{ tag: "#PYLQ0289", name: "Alpha", townHallLevel: 16 }],
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(sized({
        state: "preparation",
        preparationStartTime: "20260402T120000.000Z",
        startTime: "20260403T120000.000Z",
        endTime: "20260404T120000.000Z",
        attacksPerMember: 1,
        clan: {
          tag: "#2QG2C08UP",
          name: "CWL Alpha",
          members: [
            { tag: "#PYLQ0289", name: "Alpha", mapPosition: 1, townhallLevel: 16, attacks: [] },
          ],
        },
        opponent: {
          tag: "#Q2V8P9L2",
          name: "Opponent One",
          members: [],
        },
      })),
    };

    const result = await cwlStateService.refreshTrackedCwlStateForClan({
      cocService: cocService as any,
      clanTag: "#2QG2C08UP",
      season: "2026-04",
    });

    expect(result).toMatchObject({
      season: "2026-04",
      trackedClanCount: 1,
      refreshedClanCount: 1,
      currentRoundCount: 1,
      currentMemberCount: 1,
      historyRoundCount: 0,
      historyMemberCount: 0,
    });
    expect(prismaMock.cwlTrackedClan.findMany).not.toHaveBeenCalled();
  });

  it("records each attack's target position in opponent war order, and null without evidence", async () => {
    const warTag = buildValidCwlTag(5001);
    const member = (tag: string, position: number, defenderTag?: string) => ({
      tag,
      name: tag,
      townhallLevel: 16,
      mapPosition: position,
      attacks: defenderTag ? [{ defenderTag, stars: 3, destructionPercentage: 100 }] : [],
    });
    const war = {
      ...buildNeutralLeagueWar(HISTORY_CLAN_TAG),
      state: "warEnded",
      teamSize: 3,
      clan: {
        tag: HISTORY_CLAN_TAG,
        name: "CWL Alpha",
        members: [
          member("#PYLQ0289", 3, "#QGRJ2222"),
          member("#PYLQ0290", 7, "#CUV0PYLQ"),
          member("#PYLQ0298", 9),
        ],
      },
      opponent: {
        tag: "#Q2V8P9L2",
        name: "Opponent One",
        // League positions skip numbers; the game shows the order within this war.
        members: [member("#QGRJ2222", 14), member("#LLLL2222", 2), member("#RRRR2222", 20)],
      },
    };
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "warEnded",
        clans: [{ tag: HISTORY_CLAN_TAG, members: buildValidCwlRosterMembers(3) }],
        rounds: [{ warTags: [warTag] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(war),
    };

    await cwlStateService.refreshTrackedCwlStateForClan({
      cocService: cocService as unknown as Parameters<typeof cwlStateService.refreshTrackedCwlStateForClan>[0]["cocService"],
      clanTag: HISTORY_CLAN_TAG,
      season: "2026-04",
    });

    expect(Object.fromEntries(writtenHistoryMembers().map((row) => [row.playerTag, row.defenderPosition]))).toEqual({
      "#PYLQ0289": 2,
      "#PYLQ0290": null,
      "#PYLQ0298": null,
    });
  });

  it("prefers a live battle-day round over a later preparation round and persists the overlap prep snapshot", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP" },
    ]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "inWar",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: [{ tag: "#PYLQ0289", name: "Alpha", townHallLevel: 16 }],
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }, { warTags: [DEFAULT_WAR_TAG_2] }],
      }),
      getClanWarLeagueWar: vi.fn().mockImplementation(async (warTag: string) => {
        if (warTag === DEFAULT_WAR_TAG_1) {
          return sized({
            state: "inWar",
            preparationStartTime: "20260401T120000.000Z",
            startTime: "20260402T120000.000Z",
            endTime: "20260403T120000.000Z",
            attacksPerMember: 1,
            clan: {
              tag: "#2QG2C08UP",
              name: "CWL Alpha",
              members: [
                {
                  tag: "#PYLQ0289",
                  name: "Alpha",
                  mapPosition: 1,
                  townhallLevel: 16,
                  attacks: [{ stars: 3, destructionPercentage: 100 }],
                },
              ],
            },
            opponent: {
              tag: "#Q2V8P9L2",
              name: "Opponent One",
              members: [],
            },
          });
        }
        return sized({
          state: "preparation",
          preparationStartTime: "20260403T120000.000Z",
          startTime: "20260404T120000.000Z",
          endTime: "20260405T120000.000Z",
          attacksPerMember: 1,
          clan: {
            tag: "#2QG2C08UP",
            name: "CWL Alpha",
            members: [
              {
                tag: "#PYLQ0289",
                name: "Alpha",
                mapPosition: 1,
                townhallLevel: 16,
                attacks: [],
              },
            ],
          },
          opponent: {
            tag: "#Q2V8P9L3",
            name: "Opponent Two",
            members: [],
          },
        });
      }),
    };

    const result = await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(result).toMatchObject({
      season: "2026-04",
      trackedClanCount: 1,
      refreshedClanCount: 1,
      currentRoundCount: 1,
      currentMemberCount: 1,
    });
    expect(txMock.currentCwlRound.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          season: "2026-04",
          clanTag: "#2QG2C08UP",
          roundDay: 1,
          roundState: "inWar",
        }),
      }),
    );
    expect(txMock.cwlRoundMemberCurrent.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            season: "2026-04",
            clanTag: "#2QG2C08UP",
            playerTag: "#PYLQ0289",
            roundDay: 1,
            attacksUsed: 1,
            attacksAvailable: 1,
            sourceRoundState: "inWar",
          }),
        ]),
      }),
    );
    expect(txMock.currentCwlPrepSnapshot.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          season: "2026-04",
          clanTag: "#2QG2C08UP",
          roundDay: 2,
          roundState: "preparation",
          opponentName: "Opponent Two",
          lineupJson: expect.arrayContaining([
            expect.objectContaining({
              playerTag: "#PYLQ0289",
              playerName: "Alpha",
              mapPosition: 1,
              townHall: 16,
              subbedIn: true,
              subbedOut: false,
            }),
          ]),
        }),
      }),
    );
  });

  it("archives ended rounds into history and clears the current-round owner when no live/prep round remains", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP" },
    ]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "inWar",
        clans: [
          {
            tag: "#2QG2C08UP",
            members: [{ tag: "#PYLQ0289", name: "Alpha", townHallLevel: 16 }],
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(sized({
        state: "warEnded",
        preparationStartTime: "20260401T120000.000Z",
        startTime: "20260402T120000.000Z",
        endTime: "20260403T120000.000Z",
        attacksPerMember: 1,
        clan: {
          tag: "#2QG2C08UP",
          name: "CWL Alpha",
          members: [
            {
              tag: "#PYLQ0289",
              name: "Alpha",
              mapPosition: 1,
              townhallLevel: 16,
              attacks: [{ stars: 3, destructionPercentage: 100 }],
            },
          ],
        },
        opponent: {
          tag: "#Q2V8P9L2",
          name: "Opponent One",
          members: [],
        },
      })),
    };

    const result = await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-04",
    });

    expect(result.currentRoundCount).toBe(0);
    expect(result.historyRoundCount).toBe(1);
    expect(result.historyMemberCount).toBe(1);
    expect(txMock.currentCwlRound.deleteMany).toHaveBeenCalledWith({
      where: {
        eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
        clanTag: "#2QG2C08UP",
      },
    });
    expect(txMock.currentCwlPrepSnapshot.deleteMany).toHaveBeenCalledWith({
      where: {
        eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
        clanTag: "#2QG2C08UP",
      },
    });
    expect(txMock.cwlRoundHistory.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          season: "2026-04",
          clanTag: "#2QG2C08UP",
          roundDay: 1,
          roundState: "warEnded",
        }),
      }),
    );
    expect(txMock.cwlRoundMemberHistory.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            season: "2026-04",
            clanTag: "#2QG2C08UP",
            roundDay: 1,
            playerTag: "#PYLQ0289",
            playerName: "Alpha",
            attacksUsed: 1,
            stars: 3,
          }),
        ]),
      }),
    );
  });

  it("normalizes Clash league seasons across event-owned history and roster replacement", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    txMock.cwlPlayerClanSeason.count.mockResolvedValue(2);
    txMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 1 });
    txMock.cwlSeasonRosterState.findUnique.mockResolvedValue({
      season: "2026-08",
      clanTag: "#2QG2C08UP",
      authoritativeRosterCount: 1,
      reconciledAt: new Date("2026-08-01T00:00:00.000Z"),
    } as any);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-07-01",
        state: "warEnded",
        clans: [{ tag: "#2QG2C08UP", members: [{ tag: "#PYLQ0289", name: "Alpha", townHallLevel: 16 }] }],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue(sized({
        state: "warEnded",
        preparationStartTime: "20260701T120000.000Z",
        startTime: "20260702T120000.000Z",
        endTime: "20260703T120000.000Z",
        attacksPerMember: 1,
        clan: {
          tag: "#2QG2C08UP",
          name: "CWL Alpha",
          members: [{ tag: "#PYLQ0289", name: "Alpha", mapPosition: 1, townhallLevel: 16, attacks: [] }],
        },
        opponent: { tag: "#Q2V8P9L2", name: "Opponent One", members: [] },
      })),
    };

    await cwlStateService.refreshTrackedCwlState({
      cocService: cocService as any,
      season: "2026-08",
    });

    expect(txMock.cwlRoundMemberHistory.deleteMany).toHaveBeenCalledWith({
      where: { eventInstanceId: DEFAULT_EVENT_INSTANCE_ID, clanTag: "#2QG2C08UP", roundDay: 1 },
    });
    expect(txMock.cwlRoundMemberHistory.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([expect.objectContaining({ season: "2026-07", playerTag: "#PYLQ0289" })]),
    }));
    expect(txMock.cwlRoundHistory.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ season: "2026-07" }),
    }));
    expect(txMock.cwlPlayerClanSeason.count).toHaveBeenCalledWith({
      where: {
        eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
        cwlClanTag: "#2QG2C08UP",
      },
    });
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ season: "2026-07" }),
    }));
    expect(txMock.cwlPlayerClanSeason.deleteMany).toHaveBeenCalledWith({
      where: {
        eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
        cwlClanTag: "#2QG2C08UP",
        playerTag: { notIn: ["#PYLQ0289"] },
      },
    });
    expect(txMock.cwlSeasonRosterState.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ season: "2026-07" }),
    }));
  });

  it("keeps an existing seasonal CWL mapping without running live discovery", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP" },
    ]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([
      {
        eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
        playerTag: "#PYLQ0289",
        cwlClanTag: "#2QG2C08UP",
      },
    ]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClanWarLeagueWar: vi.fn(),
    };

    const result = await cwlStateService.refreshSeasonalCwlClanMappingsForPlayerTags({
      cocService: cocService as any,
      season: "2026-04",
      playerTags: ["#PYLQ0289"],
      candidateClanTags: ["#QGRJ"],
    });

    expect(result).toMatchObject({
      season: "2026-04",
      playerCount: 1,
      existingMappingCount: 1,
      persistedEvidenceCount: 0,
      liveEvidenceCount: 0,
      learnedClanCount: 0,
    });
    expect(txMock.cwlPlayerClanSeason.upsert).not.toHaveBeenCalled();
    expect(cocService.getClanWarLeagueGroup).toHaveBeenCalledTimes(1);
    expect(cocService.getClanWarLeagueGroup).toHaveBeenCalledWith("#QGRJ");
  });

  it("learns a missing seasonal CWL mapping from persisted CWL evidence before probing live clans", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP" },
    ]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([
      {
        eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
        playerTag: "#PYLQ0289",
        clanTag: "#2QG2C08UP",
        playerName: "Alpha",
        townHall: 16,
      },
    ]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClanWarLeagueWar: vi.fn(),
    };

    const result = await cwlStateService.refreshSeasonalCwlClanMappingsForPlayerTags({
      cocService: cocService as any,
      season: "2026-04",
      playerTags: ["#PYLQ0289"],
      candidateClanTags: ["#QGRJ"],
    });

    expect(result).toMatchObject({
      season: "2026-04",
      playerCount: 1,
      existingMappingCount: 0,
      persistedEvidenceCount: 1,
      liveEvidenceCount: 0,
      learnedClanCount: 1,
    });
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          eventInstanceId_playerTag: {
            eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
            playerTag: "#PYLQ0289",
          },
        },
        create: expect.objectContaining({
          eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
          season: "2026-04",
          playerTag: "#PYLQ0289",
          cwlClanTag: "#2QG2C08UP",
          playerName: "Alpha",
          townHall: 16,
        }),
        update: expect.objectContaining({
          eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
          cwlClanTag: "#2QG2C08UP",
          playerName: "Alpha",
          townHall: 16,
        }),
      }),
    );
    expect(cocService.getClanWarLeagueGroup).toHaveBeenCalledTimes(1);
    expect(cocService.getClanWarLeagueGroup).toHaveBeenCalledWith("#QGRJ");
  });

  it("keeps equal-round mapping selection stable when an unchanged replay skips member writes", async () => {
    const competingClan = "#2CCUGYG8V";
    const competingEvent = "event-competing";
    const unresolvedEvent = "event-unresolved";
    const refresh = historyRefreshFixture([1]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: HISTORY_CLAN_TAG }]);
    await refresh();
    const [member] = writtenHistoryMembers();
    const playerTag = member.playerTag;
    const replayedRow = { ...member, updatedAt: new Date("2026-04-04T00:00:00Z") };
    const competingRow = {
      ...member,
      clanTag: competingClan,
      eventInstanceId: competingEvent,
      updatedAt: new Date("2026-04-02T00:00:00Z"),
      round: { sourceUpdatedAt: new Date("2026-04-02T00:00:00Z") },
    };
    const historicalRows = [
      { ...replayedRow, round: { sourceUpdatedAt: new Date("2026-04-03T00:00:00Z") } },
      competingRow,
      {
        ...competingRow,
        eventInstanceId: unresolvedEvent,
        roundDay: 7,
        round: { sourceUpdatedAt: new Date("2026-04-01T00:00:00Z") },
      },
    ];
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: HISTORY_CLAN_TAG }, { tag: competingClan }]);
    prismaMock.cwlEventClan.findMany.mockResolvedValue([
      { clanTag: HISTORY_CLAN_TAG, eventInstanceId: DEFAULT_EVENT_INSTANCE_ID },
      { clanTag: competingClan, eventInstanceId: competingEvent },
    ]);
    prismaMock.cwlRoundMemberHistory.findMany.mockImplementation(async (args: Prisma.CwlRoundMemberHistoryFindManyArgs) => {
      const ids = (args.where?.eventInstanceId as { in: string[] }).in;
      const players = (args.where?.playerTag as { in: string[] }).in;
      const order = args.orderBy as Prisma.CwlRoundMemberHistoryOrderByWithRelationInput[];
      const byObservation = order.find(({ round }) => round?.sourceUpdatedAt);
      const time = (row: typeof historicalRows[number]) => byObservation ? row.round.sourceUpdatedAt : row.updatedAt;
      const direction = (byObservation?.round?.sourceUpdatedAt ?? order.find(({ updatedAt }) => updatedAt)?.updatedAt) === "asc" ? 1 : -1;
      return historicalRows.filter((row) => ids.includes(row.eventInstanceId) && players.includes(row.playerTag))
        .sort((a, b) => b.roundDay - a.roundDay || direction * (time(a).getTime() - time(b).getTime()));
    });
    const learn = () => cwlStateService.refreshSeasonalCwlClanMappingsForPlayerTags({
      season: "2026-04",
      playerTags: [playerTag],
    });
    const expected = expect.objectContaining({
      where: { eventInstanceId_playerTag: { eventInstanceId: competingEvent, playerTag } },
      create: expect.objectContaining({ eventInstanceId: competingEvent, cwlClanTag: competingClan }),
    });

    await learn();
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledWith(expected);

    // The legacy rewrite advanced member updatedAt. A no-op keeps the original storage time.
    const retainedRow = { ...replayedRow, updatedAt: new Date("2026-04-01T00:00:00Z") };
    txMock.cwlRoundMemberHistory.findMany.mockResolvedValue([retainedRow]);
    txMock.cwlRoundMemberHistory.deleteMany.mockClear();
    txMock.cwlRoundMemberHistory.createMany.mockClear();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-04-05T00:00:00Z"));
      await refresh();
    } finally {
      vi.useRealTimers();
    }
    expect(txMock.cwlRoundMemberHistory.deleteMany).not.toHaveBeenCalled();
    expect(txMock.cwlRoundMemberHistory.createMany).not.toHaveBeenCalled();
    const header = txMock.cwlRoundHistory.upsert.mock.calls.at(-1)?.[0].update;
    expect(header.sourceUpdatedAt).toEqual(new Date("2026-04-05T00:00:00Z"));
    historicalRows[0] = { ...retainedRow, round: { sourceUpdatedAt: header.sourceUpdatedAt } };
    txMock.cwlPlayerClanSeason.upsert.mockClear();

    await learn();
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledTimes(1);
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledWith(expected);

    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([member]);
    historicalRows[1] = { ...competingRow, roundDay: 2 };
    txMock.cwlPlayerClanSeason.upsert.mockClear();
    await learn();
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { eventInstanceId_playerTag: { eventInstanceId: DEFAULT_EVENT_INSTANCE_ID, playerTag } },
      create: expect.objectContaining({ eventInstanceId: DEFAULT_EVENT_INSTANCE_ID, cwlClanTag: HISTORY_CLAN_TAG }),
    }));
  });

  it("learns a missing seasonal CWL mapping from live non-tracked CWL evidence when persisted rows are absent", async () => {
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [
          {
            tag: "#2QG2C08UP",
            name: "Nontracked Clan",
          },
        ],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue({
        state: "preparation",
        attacksPerMember: 1,
        startTime: "20260403T120000.000Z",
        endTime: "20260404T120000.000Z",
        clan: {
          tag: "#2QG2C08UP",
          name: "Nontracked Clan",
          members: [
            {
              tag: "#PYLQ0289",
              name: "Alpha",
              townhallLevel: 16,
              attacks: [],
            },
          ],
        },
        opponent: {
          tag: "#Q2V8P9L2",
          name: "Opponent One",
          members: [],
        },
      }),
    };

    const result = await cwlStateService.refreshSeasonalCwlClanMappingsForPlayerTags({
      cocService: cocService as any,
      season: "2026-04",
      playerTags: ["#PYLQ0289"],
      candidateClanTags: ["#2QG2C08UP"],
    });

    expect(result).toMatchObject({
      season: "2026-04",
      playerCount: 1,
      existingMappingCount: 0,
      persistedEvidenceCount: 0,
      liveEvidenceCount: 1,
      learnedClanCount: 1,
    });
    expect(txMock.cwlPlayerClanSeason.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          eventInstanceId_playerTag: {
            eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
            playerTag: "#PYLQ0289",
          },
        },
        create: expect.objectContaining({
          eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
          season: "2026-04",
          playerTag: "#PYLQ0289",
          cwlClanTag: "#2QG2C08UP",
          playerName: "Alpha",
          townHall: 16,
        }),
      }),
    );
    expect(cocService.getClanWarLeagueGroup).toHaveBeenCalledWith("#2QG2C08UP");
    expect(cocService.getClanWarLeagueWar).toHaveBeenCalledWith(DEFAULT_WAR_TAG_1);
  });

  it("returns without inventing a mapping when no current or live CWL proof exists", async () => {
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({
        season: "2026-04",
        state: "preparation",
        clans: [{ tag: "#2QG2C08UP", name: "Nontracked Clan" }],
        rounds: [{ warTags: [DEFAULT_WAR_TAG_1] }],
      }),
      getClanWarLeagueWar: vi.fn().mockResolvedValue({
        state: "preparation",
        attacksPerMember: 1,
        startTime: "20260403T120000.000Z",
        endTime: "20260404T120000.000Z",
        clan: {
          tag: "#2QG2C08UP",
          name: "Nontracked Clan",
          members: [],
        },
        opponent: {
          tag: "#Q2V8P9L2",
          name: "Opponent One",
          members: [],
        },
      }),
    };

    const result = await cwlStateService.refreshSeasonalCwlClanMappingsForPlayerTags({
      cocService: cocService as any,
      season: "2026-04",
      playerTags: ["#PYLQ0289"],
      candidateClanTags: ["#2QG2C08UP"],
    });

    expect(result).toMatchObject({
      season: "2026-04",
      playerCount: 1,
      existingMappingCount: 0,
      persistedEvidenceCount: 0,
      liveEvidenceCount: 0,
      learnedClanCount: 0,
    });
    expect(txMock.cwlPlayerClanSeason.upsert).not.toHaveBeenCalled();
  });

  it("returns the persisted current-day lineup when the current round matches the requested day", async () => {
    prismaMock.currentCwlRound.findUnique.mockResolvedValue({
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      clanName: "CWL Alpha",
      roundDay: 2,
      roundState: "preparation",
      opponentTag: "#OPP1",
      opponentName: "Opponent One",
      preparationStartTime: new Date("2026-04-02T10:00:00.000Z"),
      startTime: new Date("2026-04-02T12:00:00.000Z"),
      endTime: new Date("2026-04-03T12:00:00.000Z"),
      sourceUpdatedAt: new Date("2026-04-02T00:00:00.000Z"),
    });
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      {
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        playerTag: "#PYLQ0289",
        roundDay: 2,
        playerName: "Alpha",
        mapPosition: 1,
        townHall: 16,
        attacksUsed: 0,
        attacksAvailable: 0,
        subbedIn: true,
        subbedOut: false,
      },
      {
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        playerTag: "#QGRJ2222",
        roundDay: 2,
        playerName: "Bravo",
        mapPosition: 2,
        townHall: 15,
        attacksUsed: 0,
        attacksAvailable: 0,
        subbedIn: true,
        subbedOut: false,
      },
    ]);

    const actual = await cwlStateService.getActualLineupForDay({
      clanTag: "#2QG2C08UP",
      season: "2026-04",
      roundDay: 2,
    });

    expect(actual).toEqual(
      expect.objectContaining({
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
        roundDay: 2,
        roundState: "preparation",
        opponentTag: "#OPP1",
        opponentName: "Opponent One",
        phaseEndsAt: new Date("2026-04-02T12:00:00.000Z"),
        members: [
          expect.objectContaining({
            playerTag: "#PYLQ0289",
            playerName: "Alpha",
            mapPosition: 1,
            subbedIn: true,
          }),
          expect.objectContaining({
            playerTag: "#QGRJ2222",
            playerName: "Bravo",
            mapPosition: 2,
            subbedIn: true,
          }),
        ],
      }),
    );
    expect(prismaMock.currentCwlPrepSnapshot.findUnique).not.toHaveBeenCalled();
  });

  it("returns the persisted history lineup when the requested day is in history", async () => {
    prismaMock.currentCwlRound.findUnique.mockResolvedValue({
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      clanName: "CWL Alpha",
      roundDay: 3,
      roundState: "inWar",
      opponentTag: "#OPP1",
      opponentName: "Opponent One",
      preparationStartTime: new Date("2026-04-03T10:00:00.000Z"),
      startTime: new Date("2026-04-03T12:00:00.000Z"),
      endTime: new Date("2026-04-04T12:00:00.000Z"),
      sourceUpdatedAt: new Date("2026-04-03T00:00:00.000Z"),
    });
    prismaMock.cwlRoundHistory.findUnique.mockResolvedValue({
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      roundDay: 1,
      clanName: "CWL Alpha",
      roundState: "warEnded",
      opponentTag: "#OPP2",
      opponentName: "Opponent Two",
      preparationStartTime: new Date("2026-04-01T10:00:00.000Z"),
      startTime: new Date("2026-04-01T12:00:00.000Z"),
      endTime: new Date("2026-04-02T12:00:00.000Z"),
      sourceUpdatedAt: new Date("2026-04-01T00:00:00.000Z"),
    });
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([
      {
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        roundDay: 1,
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        mapPosition: 1,
        townHall: 16,
        attacksUsed: 1,
        attacksAvailable: 1,
        subbedIn: true,
        subbedOut: false,
      },
    ]);

    const actual = await cwlStateService.getActualLineupForDay({
      clanTag: "#2QG2C08UP",
      season: "2026-04",
      roundDay: 1,
    });

    expect(actual).toEqual(
      expect.objectContaining({
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
        roundDay: 1,
        roundState: "warEnded",
        opponentTag: "#OPP2",
        opponentName: "Opponent Two",
        phaseEndsAt: new Date("2026-04-02T12:00:00.000Z"),
        members: [
          expect.objectContaining({
            playerTag: "#PYLQ0289",
            playerName: "Alpha",
            subbedIn: true,
          }),
        ],
      }),
    );
    expect(prismaMock.currentCwlPrepSnapshot.findUnique).not.toHaveBeenCalled();
  });

  it("returns the persisted next-day preparation lineup from the live prep snapshot when the current round remains in war", async () => {
    prismaMock.currentCwlRound.findUnique.mockResolvedValue({
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      clanName: "CWL Alpha",
      roundDay: 1,
      roundState: "inWar",
      opponentTag: "#OPP1",
      opponentName: "Opponent One",
      preparationStartTime: new Date("2026-04-01T10:00:00.000Z"),
      startTime: new Date("2026-04-01T12:00:00.000Z"),
      endTime: new Date("2026-04-02T12:00:00.000Z"),
      sourceUpdatedAt: new Date("2026-04-01T00:00:00.000Z"),
    });
    prismaMock.currentCwlPrepSnapshot.findUnique.mockResolvedValue({
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      clanName: "CWL Alpha",
      roundDay: 2,
      roundState: "preparation",
      opponentTag: "#OPP2",
      opponentName: "Opponent Two",
      preparationStartTime: new Date("2026-04-02T10:00:00.000Z"),
      startTime: new Date("2026-04-02T12:00:00.000Z"),
      endTime: new Date("2026-04-03T12:00:00.000Z"),
      lineupJson: [
        {
          playerTag: "#QGRJ2222",
          playerName: "Bravo",
          mapPosition: 1,
          townHall: 15,
          subbedIn: true,
          subbedOut: false,
        },
        {
          playerTag: "#CUV9082",
          playerName: "Charlie",
          mapPosition: 2,
          townHall: 15,
          subbedIn: true,
          subbedOut: false,
        },
      ],
      sourceUpdatedAt: new Date("2026-04-02T00:00:00.000Z"),
    });

    const actual = await cwlStateService.getActualLineupForDay({
      clanTag: "#2QG2C08UP",
      season: "2026-04",
      roundDay: 2,
    });

    expect(prismaMock.currentCwlPrepSnapshot.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          eventInstanceId_clanTag: {
            eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
            clanTag: "#2QG2C08UP",
          },
        },
      }),
    );
    expect(actual).toEqual(
      expect.objectContaining({
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
        roundDay: 2,
        roundState: "preparation",
        opponentTag: "#OPP2",
        opponentName: "Opponent Two",
        phaseEndsAt: new Date("2026-04-02T12:00:00.000Z"),
        members: [
          expect.objectContaining({
            playerTag: "#QGRJ2222",
            playerName: "Bravo",
            attacksUsed: 0,
            attacksAvailable: 0,
            subbedIn: true,
          }),
          expect.objectContaining({
            playerTag: "#CUV9082",
            playerName: "Charlie",
            attacksUsed: 0,
            attacksAvailable: 0,
            subbedIn: true,
          }),
        ],
      }),
    );
  });

  it("returns null for a future day that is not yet in preparation", async () => {
    prismaMock.currentCwlRound.findUnique.mockResolvedValue({
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      clanName: "CWL Alpha",
      roundDay: 1,
      roundState: "inWar",
      opponentTag: "#OPP1",
      opponentName: "Opponent One",
      preparationStartTime: new Date("2026-04-01T10:00:00.000Z"),
      startTime: new Date("2026-04-01T12:00:00.000Z"),
      endTime: new Date("2026-04-02T12:00:00.000Z"),
      sourceUpdatedAt: new Date("2026-04-01T00:00:00.000Z"),
    });

    const actual = await cwlStateService.getActualLineupForDay({
      clanTag: "#2QG2C08UP",
      season: "2026-04",
      roundDay: 4,
    });

    expect(actual).toBeNull();
    expect(prismaMock.currentCwlPrepSnapshot.findUnique).toHaveBeenCalledTimes(1);
  });

  it("loads the persisted battle-day start timestamp from current, history, and prep owners", async () => {
    prismaMock.currentCwlRound.findUnique.mockResolvedValue({
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      clanName: "CWL Alpha",
      roundDay: 2,
      roundState: "inWar",
      opponentTag: "#OPP1",
      opponentName: "Opponent One",
      preparationStartTime: new Date("2026-04-02T10:00:00.000Z"),
      startTime: new Date("2026-04-02T12:00:00.000Z"),
      endTime: new Date("2026-04-03T12:00:00.000Z"),
      sourceUpdatedAt: new Date("2026-04-02T00:00:00.000Z"),
    });
    prismaMock.cwlRoundHistory.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.eventInstanceId_clanTag_roundDay.roundDay === 1) {
        return {
          eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
          season: "2026-04",
          clanTag: "#2QG2C08UP",
          clanName: "CWL Alpha",
          roundDay: 1,
          roundState: "warEnded",
          opponentTag: "#OPP0",
          opponentName: "Opponent Zero",
          preparationStartTime: new Date("2026-04-01T10:00:00.000Z"),
          startTime: new Date("2026-04-01T12:00:00.000Z"),
          endTime: new Date("2026-04-02T12:00:00.000Z"),
        };
      }
      return null;
    });
    prismaMock.currentCwlPrepSnapshot.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.eventInstanceId_clanTag.clanTag === "#2QG2C08UP") {
        return {
          eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
          season: "2026-04",
          clanTag: "#2QG2C08UP",
          clanName: "CWL Alpha",
          roundDay: 3,
          roundState: "preparation",
          opponentTag: "#OPP2",
          opponentName: "Opponent Two",
          preparationStartTime: new Date("2026-04-03T10:00:00.000Z"),
          startTime: new Date("2026-04-03T12:00:00.000Z"),
          endTime: new Date("2026-04-04T12:00:00.000Z"),
          sourceUpdatedAt: new Date("2026-04-03T00:00:00.000Z"),
          lineupJson: [],
        };
      }
      return null;
    });

    await expect(
      cwlStateService.getBattleDayStartForClanDay({
        clanTag: "#2QG2C08UP",
        season: "2026-04",
        roundDay: 2,
      }),
    ).resolves.toEqual(new Date("2026-04-02T12:00:00.000Z"));
    await expect(
      cwlStateService.getBattleDayStartForClanDay({
        clanTag: "#2QG2C08UP",
        season: "2026-04",
        roundDay: 1,
      }),
    ).resolves.toEqual(new Date("2026-04-01T12:00:00.000Z"));
    await expect(
      cwlStateService.getBattleDayStartForClanDay({
        clanTag: "#2QG2C08UP",
        season: "2026-04",
        roundDay: 3,
      }),
    ).resolves.toEqual(new Date("2026-04-03T12:00:00.000Z"));
    await expect(
      cwlStateService.getBattleDayStartForClanDay({
        clanTag: "#2QG2C08UP",
        season: "2026-04",
        roundDay: 4,
      }),
    ).resolves.toBeNull();
  });

  it("counts persisted participation through the requested day from current and history member rows", async () => {
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289" },
      { playerTag: "#PYLQ0289" },
      { playerTag: "#QGRJ2222" },
    ]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289" },
      { playerTag: "#VJQ28888" },
    ]);

    const counts = await cwlStateService.getParticipationCountsForClanDay({
      clanTag: "#2QG2C08UP",
      season: "2026-04",
      throughRoundDay: 2,
    });

    expect(prismaMock.cwlRoundMemberHistory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
          clanTag: "#2QG2C08UP",
          roundDay: { lte: 2 },
          subbedIn: true,
        }),
        select: { playerTag: true },
      }),
    );
    expect(prismaMock.cwlRoundMemberCurrent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
          clanTag: "#2QG2C08UP",
          roundDay: { lte: 2 },
          subbedIn: true,
        }),
        select: { playerTag: true },
      }),
    );
    expect(counts.get("#PYLQ0289")).toBe(3);
    expect(counts.get("#QGRJ2222")).toBe(1);
    expect(counts.get("#VJQ28888")).toBe(1);
  });

  it("builds a DB-first season roster view with linked-user and current-round context", async () => {
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([
      {
        season: "2026-04",
        cwlClanTag: "#2QG2C08UP",
        playerTag: "#PYLQ0289",
        playerName: "Stored Alpha",
        townHall: 16,
        daysParticipated: 2,
        lastRoundDay: 2,
      },
      {
        season: "2026-04",
        cwlClanTag: "#2QG2C08UP",
        playerTag: "#QGRJ2222",
        playerName: "Stored Bravo",
        townHall: 15,
        daysParticipated: 1,
        lastRoundDay: 1,
      },
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        currentWeight: 177,
        role: "leader",
      },
    ]);
    prismaMock.currentCwlRound.findUnique.mockResolvedValue({
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      roundDay: 3,
      clanName: "CWL Alpha",
      opponentTag: "#OPP1",
      opponentName: "Opponent One",
      roundState: "preparation",
      startTime: new Date("2026-04-03T12:00:00.000Z"),
      endTime: new Date("2026-04-04T12:00:00.000Z"),
    });
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      {
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        playerTag: "#PYLQ0289",
        playerName: "Round Alpha",
        townHall: 16,
        attacksUsed: 0,
        attacksAvailable: 0,
        subbedIn: true,
      },
    ]);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        playerName: "Linked Alpha",
        discordUserId: "111111111111111111",
        discordUsername: "alpha-user",
      },
    ]);

    const roster = await cwlStateService.listSeasonRosterForClan({
      clanTag: "#2QG2C08UP",
      season: "2026-04",
    });

    expect(roster).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          playerTag: "#QGRJ2222",
          playerName: "Stored Bravo",
          linkedDiscordUserId: null,
          daysParticipated: 1,
          currentRound: expect.objectContaining({
            roundDay: 3,
            inCurrentLineup: false,
            opponentTag: "#OPP1",
          }),
        }),
        expect.objectContaining({
          playerTag: "#PYLQ0289",
          playerName: "Linked Alpha",
          linkedDiscordUserId: "111111111111111111",
          linkedDiscordUsername: "alpha-user",
          daysParticipated: 2,
          currentWeight: 177,
          role: "leader",
          currentRound: expect.objectContaining({
            roundDay: 3,
            inCurrentLineup: true,
            attacksUsed: 0,
            attacksAvailable: 0,
          }),
        }),
      ]),
    );
  });

  it("resolves CWL weights in the invoking guild and clan, ahead of cache-only sources", async () => {
    const playerTag = "#PYLQ0289";
    const clanTag = "#2QG2C08UP";
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([{
      season: "2026-04",
      cwlClanTag: clanTag,
      playerTag,
      playerName: "CWL Player",
      townHall: 16,
      daysParticipated: 1,
      lastRoundDay: 1,
    }] as never);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([{
      playerTag,
      clanTag,
      weight: 170000,
      sourceSyncedAt: new Date("2026-04-02T00:00:00.000Z"),
    }, {
      playerTag,
      clanTag: "#CLANB",
      weight: 260000,
      sourceSyncedAt: new Date("2026-04-08T00:00:00.000Z"),
    }] as never);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([{
      playerTag,
      latestKnownWeight: 240000,
      lastSyncedAt: new Date("2026-04-03T00:00:00.000Z"),
    }] as never);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([{
      playerTag,
      weight: 250000,
      source: "manual",
      measuredAt: new Date("2026-04-04T00:00:00.000Z"),
    }] as never);
    prismaMock.playerCurrent.findMany.mockResolvedValue([{
      playerTag,
      currentWeight: 260000,
      currentWeightSource: "accounts-refresh",
      currentWeightMeasuredAt: new Date("2026-04-05T00:00:00.000Z"),
      role: null,
    }] as never);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      { scopeKey: "guild:guild-cwl|clan:2QG2C08UP", playerTag, deferredWeight: 180000, createdAt: new Date("2026-04-06T00:00:00.000Z") },
      { scopeKey: "guild:guild-cwl", playerTag, deferredWeight: 190000, createdAt: new Date("2026-04-07T00:00:00.000Z") },
    ] as never);

    const roster = await cwlStateService.listSeasonRosterForClan({ clanTag, season: "2026-04", guildId: "guild-cwl" });

    expect(roster[0]?.currentWeight).toBe(180000);
    expect(roster[0]?.currentWeightStatus).toBe("deferred");
    expect(prismaMock.fwaClanMemberCurrent.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.fwaPlayerCatalog.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.externalPlayerWeightCurrent.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.playerCurrent.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.weightInputDeferment.findMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.weightInputDeferment.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ guildId: "guild-cwl", scopeKey: { in: ["guild:guild-cwl|clan:2QG2C08UP", "guild:guild-cwl"] } }),
    }));
  });

  it("returns one normalized canonical row when duplicate persisted tags differ only by case", async () => {
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([
      {
        season: "2026-04",
        cwlClanTag: "#2QG2C08UP",
        playerTag: "#pylq0289",
        playerName: "Lower Alpha",
        townHall: 16,
        daysParticipated: 2,
        lastRoundDay: 2,
      },
      {
        season: "2026-04",
        cwlClanTag: "#2QG2C08UP",
        playerTag: "#PYLQ0289",
        playerName: "Upper Alpha",
        townHall: 17,
        daysParticipated: 4,
        lastRoundDay: 3,
      },
      {
        season: "2026-04",
        cwlClanTag: "#2QG2C08UP",
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        townHall: 15,
        daysParticipated: 1,
        lastRoundDay: 1,
      },
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        currentWeight: 177,
        role: "leader",
      },
    ]);
    prismaMock.currentCwlRound.findUnique.mockResolvedValue({
      eventInstanceId: DEFAULT_EVENT_INSTANCE_ID,
      season: "2026-04",
      clanTag: "#2QG2C08UP",
      roundDay: 3,
      clanName: "CWL Alpha",
      opponentTag: "#OPP1",
      opponentName: "Opponent One",
      roundState: "preparation",
      startTime: new Date("2026-04-03T12:00:00.000Z"),
      endTime: new Date("2026-04-04T12:00:00.000Z"),
    });
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      {
        season: "2026-04",
        clanTag: "#2QG2C08UP",
        playerTag: "#PYLQ0289",
        playerName: "Round Alpha",
        townHall: 16,
        attacksUsed: 0,
        attacksAvailable: 0,
        subbedIn: true,
      },
    ]);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        playerName: "Linked Alpha",
        discordUserId: "111111111111111111",
        discordUsername: "alpha-user",
      },
    ]);

    const roster = await cwlStateService.listSeasonRosterForClan({
      clanTag: "#2QG2C08UP",
      season: "2026-04",
    });

    expect(roster).toHaveLength(2);
    expect(roster.map((row) => row.playerTag)).toEqual(["#PYLQ0289", "#QGRJ2222"]);
    expect(roster[0]).toEqual(
      expect.objectContaining({
        playerTag: "#PYLQ0289",
        playerName: "Linked Alpha",
        townHall: 16,
        currentWeight: 177,
        role: "leader",
        linkedDiscordUserId: "111111111111111111",
        linkedDiscordUsername: "alpha-user",
        daysParticipated: 2,
        currentRound: expect.objectContaining({
          roundDay: 3,
          inCurrentLineup: true,
          opponentTag: "#OPP1",
        }),
      }),
    );
    expect(roster[1]).toEqual(
      expect.objectContaining({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        linkedDiscordUserId: null,
        daysParticipated: 1,
      }),
    );
  });
});
